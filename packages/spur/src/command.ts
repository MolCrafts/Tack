/**
 * `tack spur`: start, follow and cancel spur runs from a terminal.
 *
 * A run never runs in the terminal's process. It goes to `tack web`, which
 * opens a titled session for it in the workspace (or joins `--session`), so
 * every run is a conversation the browser lists; the Spur panel follows
 * its phases and agents and the return value arrives in that conversation.
 * Reaching `tack web` (starting it when none answers) is @tack/devkit's.
 *
 * Declared in package.json (`tack.commands.spur`); Tack runs
 * `run(argv, context)` in its own process.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, type WebClientDeps, type WebConnection, webApi } from "@tack/devkit";
import { auditPerformance } from "./benchmark/audit.js";
import type { RunView } from "./runs.js";
import { gpuBudget, withGpus } from "./gpus.js";
import { loadDirectory, readLoad, sampleHost } from "./load.js";
import { latest, readJournal } from "./loop/journal.js";
import { journalDirectory } from "./persist.js";
import { describeAdvice } from "./loop/tuning.js";
import { profileOf, renderProfile } from "./profile.js";
import { renderReport, runReport } from "./report.js";
import { renderStats, runStats, together } from "./stats.js";

const API = "/api/tack/spur";

const USAGE = `Usage: tack spur <command> [options]

Spur runs dev, opt or dev followed by opt when args.pipeline is set.
Independent checks gate each change. PR delivery and a read-only Rein
review are opt-in. Omit pipeline to use the classic workflow. Every run belongs to a session of \`tack web\`
(started in the background when none is running), so the browser's Spur
panel and the session's conversation show it live.

Commands:
  run [options]                start a run in a new session (or --session)
  status <run-id> [--follow]   a run's phase, agents and recent lines
  cancel <run-id> [--after-steps|--after-items|--after-queue]
                               cancel immediately, or finish active steps /
                               started items / already-queued items first
  stop <run-id> [--policy immediate|after-steps|after-items|after-queue]
                               stop with explicit policy (same shorthand flags
                               --immediate, --after-steps, --after-items, --after-queue)
  pause <run-id> [--immediate|--after-steps]
                               pause new dispatches & step launches without
                               losing active work
  unpause <run-id>             resume a paused run in place
  resume <run-id> [--agents <n>] [--gpus <n>] [--more-waves <n>] [--provider <provider>] [--args-file <file>]
                               carry on a run that was cancelled, cut off or
                               ended early (including across versions): finished
                               steps are not done again, and --more-waves adds
                               discovery waves beyond where it stopped
  add <run-id> --args-file <file>
                               give a run more work: {"items": [{slug, kind,
                               title, acceptance, ...}]}
  stats [<run-id>...]          agents at once, agent time per feature, time and
                               failures per step, waits for files and merges;
                               without an id, every run that is going, and
                               several also added together
  profile <run-id>             where its time and tokens went: per step, item,
                               command and compute job, and how much of it was
                               the model; read from the run's journal, also
                               long after its end and with no \`tack web\` up
  report [<run-id>...] [--window <min>] [--every <min>] [--out <file>]
                               the same in short, as tables: the last minutes
                               (default 30) beside the whole run, CPU and GPU
                               load, and progress per area; --every repeats it
                               until the runs end, --out also writes it to a file
  audit <evidence.json> --contract <contract.json> --sha256 <digest> --head <commit>
                               verify a performance record offline

Options for run:
  --args <json>                spur's args (target, goal, oracle, compute, ...), a JSON object
  --args-file <file>           the same, read from a file
  In classic runs, args.chief_change with checkout, branch and check authorizes
  checked local Spur changes by the chief (Codex and Rein, see the Spur guide).
  --workspace <dir>            where the new session works (default: the current directory)
  --session <id>               start the run in this existing session instead
  --title <title>              the new session's title (default: "Spur")
  --gpus <n>                   how many GPUs may be in use at once (molq's gpu_budget);
                               asked for when it is missing
  --agents <n>                 how many agents work at once (default: args.agents, else 16;
                               for resume: as before)
  --provider <provider>        subagent provider for agent() (default: the plugin's, normally codex)
  --follow                     stay and print progress until the run ends

Common options:
  --url <origin>               the \`tack web\` origin (default: the last login, or TACK_WEB_URL)
  --no-start                   fail instead of starting \`tack web\` when none answers
  --json                       print JSON

Examples:
  tack spur run --args-file args.json --title "Atomiverse vs QE 7.6" --follow
  tack spur status <run-id> --follow
`;

/** The options each command reads, besides the common ones: any other is refused, or whoever gave it would think it did something. */
const COMMON = ["url", "no-start", "json", "help"];
const OPTIONS: Record<string, readonly string[]> = {
  run: ["args", "args-file", "workspace", "session", "title", "gpus", "agents", "provider", "follow"],
  resume: ["args", "args-file", "gpus", "agents", "more-waves", "provider", "follow"],
  status: ["follow"],
  cancel: ["immediate", "after-steps", "after-items", "after-queue"],
  stop: ["policy", "immediate", "after-steps", "after-items", "after-queue"],
  pause: ["immediate", "after-steps"],
  unpause: [],
  add: ["args", "args-file"],
  stats: [],
  profile: [],
  report: ["window", "every", "out"],
  audit: ["contract", "sha256", "head"],
};

const time = (iso: string) => iso.slice(11, 19);

/** Lines describing what changed in a run since `seen`, oldest first; marks them seen. */
export function progressLines(run: RunView, seen: Set<string>): string[] {
  const events: { at: string; key: string; text: string }[] = [];
  for (const agent of run.agents) {
    const name = `agent #${agent.seq} ${agent.label}${agent.phase === undefined ? "" : ` [${agent.phase}]`}`;
    events.push({ at: agent.startedAt, key: `a${agent.seq}:start`, text: `${name} started` });
    if (agent.outcome !== "running") events.push({ at: agent.endedAt ?? agent.startedAt, key: `a${agent.seq}:end`, text: `${name} ${agent.outcome}` });
  }
  for (const line of run.lines) events.push({ at: line.at, key: `l${line.at}:${line.kind}:${line.text}`, text: line.kind === "phase" ? `phase ${line.text}` : line.text });
  events.sort((a, b) => a.at.localeCompare(b.at));
  const out: string[] = [];
  for (const event of events) {
    if (seen.has(event.key)) continue;
    seen.add(event.key);
    out.push(`${time(event.at)}  ${event.text}`);
  }
  return out;
}

function summary(run: RunView): string {
  const running = run.agents.filter((agent) => agent.outcome === "running").length;
  return [
    `run ${run.id}: ${run.status}${run.phase === undefined ? "" : `, phase ${run.phase}`}`,
    `  agents: ${run.agents.length} started, ${running} running${run.saved === undefined ? "" : `; session ${run.saved.sessionId}; provider ${run.saved.provider}`}`,
    ...(run.error === undefined ? [] : [`  error: ${run.error}`]),
  ].join("\n");
}

async function follow(deps: WebClientDeps, connection: WebConnection, runId: string, ctx: CommandContext, json: boolean): Promise<number> {
  const seen = new Set<string>();
  for (;;) {
    const run = (await webApi(deps, connection, API, { query: { run: runId } })).run as RunView;
    if (!json) for (const line of progressLines(run, seen)) ctx.out(`${line}\n`);
    if (run.status !== "running") {
      if (json) ctx.out(`${JSON.stringify(run, null, 2)}\n`);
      else {
        ctx.out(`${summary(run)}\n`);
        if (run.value !== undefined && run.value !== null) ctx.out(`${typeof run.value === "string" ? run.value : JSON.stringify(run.value, null, 2)}\n`);
      }
      if (run.status !== "completed") return 1;
      const result = run.value as { pipeline?: unknown; status?: string } | undefined;
      return Array.isArray(result?.pipeline) && result?.status === "blocked" ? 2 : 0;
    }
    await deps.sleep(5_000);
  }
}

async function askGpus(): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (;;) {
      const answer = (await terminal.question("How many GPUs may this run use at the same time? ")).trim();
      if (/^\d+$/.test(answer)) return answer;
    }
  } finally {
    terminal.close();
  }
}

function readArgs(values: { args?: string; "args-file"?: string }, cwd: string): Record<string, unknown> | undefined {
  if (values.args !== undefined && values["args-file"] !== undefined) throw new CommandError("pass --args or --args-file, not both");
  const text = values["args-file"] !== undefined ? readFileSync(resolve(cwd, values["args-file"]), "utf8") : values.args;
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CommandError(`spur's args are not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new CommandError("spur's args must be a JSON object");
  return parsed as Record<string, unknown>;
}

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<WebClientDeps> = {}): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        args: { type: "string" },
        contract: { type: "string" },
        sha256: { type: "string" },
        head: { type: "string" },
        "args-file": { type: "string" },
        workspace: { type: "string" },
        session: { type: "string" },
        title: { type: "string" },
        provider: { type: "string" },
        agents: { type: "string" },
        gpus: { type: "string" },
        follow: { type: "boolean" },
        url: { type: "string" },
        "no-start": { type: "boolean" },
        policy: { type: "string" },
        immediate: { type: "boolean" },
        "after-steps": { type: "boolean" },
        "after-items": { type: "boolean" },
        "after-queue": { type: "boolean" },
        "more-waves": { type: "string" },
        json: { type: "boolean" },
        window: { type: "string" },
        every: { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    ctx.err(`tack spur: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, target] = positionals;
  if (values.help || command === "help") {
    ctx.out(USAGE);
    return 0;
  }
  if (command === undefined) {
    ctx.err(USAGE);
    return 2;
  }
  const workspace = resolve(deps.cwd, values.workspace ?? ".");
  const json = values.json === true;
  try {
    const reads = OPTIONS[command];
    if (reads === undefined) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
    const unread = Object.keys(values).filter((name) => !COMMON.includes(name) && !reads.includes(name));
    if (unread.length > 0) throw new CommandError(`${command} does not take ${unread.map((name) => `--${name}`).join(", ")}`);
    if (command === "audit") {
      if (!target || !values.contract || !values.sha256 || !values.head)
        throw new CommandError("audit needs an evidence file, --contract, --sha256 and --head");
      const report = auditPerformance(
        readFileSync(resolve(deps.cwd, values.contract), "utf8"),
        readFileSync(resolve(deps.cwd, target)),
        values.sha256,
        values.head,
      );
      ctx.out(JSON.stringify(report, null, 2) + "\n");
      return report.ok ? 0 : 2;
    }
    if (command === "profile") {
      if (target === undefined) throw new CommandError("profile needs a run id");
      const journals = journalDirectory();
      // The journal of the run that carried it on has all of it.
      const id = latest(journals, target);
      let entries;
      try {
        entries = readJournal(journals, id);
      } catch (error) {
        throw new CommandError(`no journal of run ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const profile = profileOf(entries);
      ctx.out(json ? `${JSON.stringify(profile, null, 2)}\n` : `${renderProfile(profile)}${profile.advice.length > 0 ? `\nadvice of the chief:\n${profile.advice.map(describeAdvice).join("\n")}\n` : ""}`);
      return 0;
    }
    if (!["run", "stats", "report"].includes(command) && target === undefined) throw new CommandError(`${command} needs a run id`);
    if (command === "run" && target !== undefined) throw new CommandError(`run takes no positional argument (got "${target}"); pass spur's args with --args or --args-file`);
    const connection = await connectWeb(ctx, deps, { probe: `${API}?session=none`, plugin: "@tack/spur", ...(values.url !== undefined && { url: values.url }), start: values["no-start"] !== true, cwd: workspace });
    if (command === "status") {
      if (values.follow) return await follow(deps, connection, target!, ctx, json);
      const run = (await webApi(deps, connection, API, { query: { run: target! } })).run as RunView;
      ctx.out(json ? `${JSON.stringify(run, null, 2)}\n` : `${summary(run)}\n${progressLines(run, new Set()).slice(-10).join("\n")}\n`);
      return 0;
    }
    if (command === "stats") {
      const ids = positionals.length > 1 ? positionals.slice(1) : ((await webApi(deps, connection, API)).runs as RunView[]).filter((run) => run.status === "running").map((run) => run.id);
      if (ids.length === 0) throw new CommandError("no run is going; name one");
      const runs = await Promise.all(ids.map(async (id) => (await webApi(deps, connection, API, { query: { run: id } })).run as RunView));
      const reports = [...runs.map((run) => ({ title: `run ${run.id}`, stats: runStats(run) })), ...(runs.length > 1 ? [{ title: `all ${runs.length} runs together`, stats: runStats(together(runs)) }] : [])];
      ctx.out(json ? `${JSON.stringify(reports.length === 1 ? reports[0]!.stats : reports, null, 2)}\n` : reports.map(({ title, stats }) => (reports.length === 1 ? "" : `== ${title}\n`) + renderStats(stats)).join("\n"));
      return 0;
    }
    if (command === "report") {
      const minutes = (name: "window" | "every") => {
        if (values[name] !== undefined && !/^[1-9]\d*$/.test(values[name])) throw new CommandError(`--${name} must be a positive whole number of minutes (got "${values[name]}")`);
        return values[name] === undefined ? undefined : Number(values[name]);
      };
      const every = minutes("every");
      const windowMin = minutes("window") ?? every ?? 30;
      const ids = positionals.length > 1 ? positionals.slice(1) : ((await webApi(deps, connection, API)).runs as RunView[]).filter((run) => run.status === "running").map((run) => run.id);
      if (ids.length === 0) throw new CommandError("no run is going; name one");
      const stop = every === undefined ? undefined : sampleHost(loadDirectory());
      try {
        for (;;) {
          const runs = await Promise.all(ids.map(async (id) => (await webApi(deps, connection, API, { query: { run: id } })).run as RunView));
          const going = runs.some((run) => run.status === "running");
          const views = runs.length === 1 ? runs : [...runs, together(runs)];
          const reports = views.map((run, i) => ({ title: i === runs.length ? `All ${runs.length} runs` : `spur ${run.id.slice(0, 8)}`, report: runReport(run, readLoad(loadDirectory()), windowMin) }));
          const text = json ? `${JSON.stringify(reports, null, 2)}\n` : reports.map(({ title, report }) => renderReport(report, title)).join("\n");
          ctx.out(text);
          if (values.out !== undefined) writeFileSync(resolve(deps.cwd, values.out), text);
          if (every === undefined || !going) return 0;
          await deps.sleep(every * 60_000);
        }
      } finally {
        stop?.();
      }
    }
    if (command === "add") {
      const items = readArgs(values, deps.cwd)?.items;
      if (!Array.isArray(items)) throw new CommandError('add needs --args or --args-file with {"items": [...]}');
      const done = await webApi(deps, connection, API, { body: { action: "add", run: target, items } });
      ctx.out(json ? `${JSON.stringify(done)}\n` : `${String(done.said)}\n`);
      return 0;
    }
    if (command === "pause") {
      if (values.immediate && values["after-steps"]) throw new CommandError("pick one pause mode: --immediate or --after-steps");
      const mode = values.immediate ? "immediate" : "after_steps";
      const done = await webApi(deps, connection, API, { body: { action: "pause", run: target, mode } });
      ctx.out(json ? `${JSON.stringify(done)}\n` : `paused ${target} (${mode}); run tack spur unpause ${target} to resume\n`);
      return 0;
    }
    if (command === "unpause") {
      const done = await webApi(deps, connection, API, { body: { action: "unpause", run: target } });
      ctx.out(json ? `${JSON.stringify(done)}\n` : `resumed ${target}\n`);
      return 0;
    }
    if (command === "cancel" || command === "stop") {
      const picked = [
        values.immediate ? "immediate" : undefined,
        values["after-steps"] ? "after_steps" : undefined,
        values["after-items"] ? "after_items" : undefined,
        values["after-queue"] ? "after_queue" : undefined,
        values.policy?.replace(/-/g, "_"),
      ].filter((one): one is string => one !== undefined);
      const unique = [...new Set(picked)];
      if (unique.length > 1) throw new CommandError(`pick one stop policy (got ${unique.join(", ")})`);
      const policy = unique[0] ?? (command === "stop" ? "after_steps" : "immediate");
      if (!["immediate", "after_steps", "after_items", "after_queue"].includes(policy)) {
        throw new CommandError(`unknown stop policy "${policy}"; choose immediate, after-steps, after-items or after-queue`);
      }
      if (policy === "immediate") {
        const done = await webApi(deps, connection, API, { body: { action: "cancel", run: target } });
        ctx.out(json ? `${JSON.stringify(done)}\n` : `cancelled ${target}\n`);
        return 0;
      }
      const done = await webApi(deps, connection, API, {
        body: policy === "after_steps" && command === "cancel" ? { action: "end", run: target } : { action: "stop", run: target, policy },
      });
      ctx.out(json ? `${JSON.stringify(done)}\n` : `${target}: ${String(done.status ?? `stopping (${policy})`)}; tack spur status ${target} --follow waits for it\n`);
      return 0;
    }
    if (values.agents !== undefined && !/^[1-9]\d*$/.test(values.agents)) throw new CommandError(`--agents must be a positive whole number (got "${values.agents}")`);
    if (values["more-waves"] !== undefined && !/^[1-9]\d*$/.test(values["more-waves"])) throw new CommandError(`--more-waves must be a positive whole number (got "${values["more-waves"]}")`);
    const agents = values.agents === undefined ? {} : { agents: Number(values.agents) };
    const moreWaves = values["more-waves"] === undefined ? {} : { more_waves: Number(values["more-waves"]) };
    if (command === "run" && values.session !== undefined && (values.workspace !== undefined || values.title !== undefined)) throw new CommandError("--session joins an existing session; --workspace and --title apply only to a new one");
    if (values.gpus !== undefined && !/^\d+$/.test(values.gpus)) throw new CommandError(`--gpus must be a whole number (got "${values.gpus}")`);
    let given = readArgs(values, deps.cwd);
    if (command === "run") {
      const gpus = values.gpus ?? (gpuBudget(given) === "unasked" && process.stdin.isTTY ? await askGpus() : undefined);
      if (gpus !== undefined) given = withGpus(given, Number(gpus));
    }
    const started = await webApi(deps, connection, API, {
      body:
        command === "resume"
          ? { action: "resume", run: target, ...(given !== undefined && { args: given }), ...agents, ...moreWaves, ...(values.gpus !== undefined && { gpu_budget: Number(values.gpus) }), ...(values.provider !== undefined && { provider: values.provider }) }
          : {
              action: "run",
              ...(values.session !== undefined ? { session: values.session } : { workspace, ...(values.title !== undefined && { title: values.title }) }),
              ...((given !== undefined || values.agents !== undefined) && { args: { ...given, ...agents } }),
              ...(values.provider !== undefined && { provider: values.provider }),
            },
    });
    if (json && !values.follow) ctx.out(`${JSON.stringify({ ...started, web: connection.origin }, null, 2)}\n`);
    else if (!json) {
      ctx.out(`${command === "resume" ? "carrying on as" : "started spur:"} run ${String(started.runId)} in session ${String(started.sessionId)}${started.jobId === null ? "" : ` (job ${String(started.jobId)})`}\n`);
      ctx.out(`  watch it in ${connection.origin}: open the session, or the Spur panel; or: tack spur status ${String(started.runId)} --follow\n`);
    }
    return values.follow ? await follow(deps, connection, String(started.runId), ctx, json) : 0;
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    ctx.err(`tack spur: ${error.message}\n`);
    return 1;
  }
}
