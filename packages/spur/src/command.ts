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
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, type WebClientDeps, webApi } from "@tack/devkit";
import { gpuBudget, withGpus } from "./gpus.js";
import { SPUR_API } from "./host.js";
import { loadDirectory, readLoad, sampleHost } from "./load.js";
import { hasJournal, latest, readJournal } from "./loop/journal.js";
import { describeAdvice } from "./loop/tuning.js";
import { journalDirectory } from "./persist.js";
import { profileOf, renderProfile } from "./profile.js";
import { renderReport, runReport } from "./report.js";
import type { RunView } from "./runs.js";
import { renderStats, runStats, together } from "./stats.js";

const USAGE = `Usage: tack spur <command> [options]

A census finds what the project needs, a lead takes the items on, one worker
does each of them, a reviewer checks it, and it is merged or opened as a PR.
Every run belongs to a session of \`tack web\`
(started in the background when none is running), so the browser's Spur
panel and the session's conversation show it live.

Commands:
  run [options]                start a run in a new session (or --session)
  status <run-id> [--follow]   a run's phase, agents and recent lines
  cancel <run-id> [--after-steps|--after-items|--after-queue]
                               cancel immediately, or finish active steps /
                               started items / already-queued items first
  stop <run-id> [--policy immediate|after-steps|after-items|after-queue]
                               the same, after the active steps unless told
                               otherwise (--immediate, --after-items … for short)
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

Options for run:
  --args <json>                spur's args (target, goal, oracle, compute, ...), a JSON object
  --args-file <file>           the same, read from a file
                               (args.chief_change lets the chief change Spur, see the guide)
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

const text = { type: "string" } as const;
const flag = { type: "boolean" } as const;
const POLICIES = { immediate: flag, "after-steps": flag, "after-items": flag, "after-queue": flag };
const ARGS = { args: text, "args-file": text };
const START = { ...ARGS, gpus: text, agents: text, provider: text, follow: flag };
const COMMON = { url: text, "no-start": flag, json: flag, help: { ...flag, short: "h" } };
/** The options each command reads, besides the common ones: any other is refused, or whoever gave it would think it did something. */
const OPTIONS = {
  run: { ...START, workspace: text, session: text, title: text },
  resume: { ...START, "more-waves": text },
  status: { follow: flag },
  cancel: POLICIES,
  stop: { ...POLICIES, policy: text },
  pause: { immediate: flag, "after-steps": flag },
  unpause: {},
  add: ARGS,
  stats: {},
  profile: {},
  report: { window: text, every: text, out: text },
};
const ALL = { ...COMMON, ...OPTIONS.run, ...OPTIONS.resume, ...OPTIONS.stop, ...OPTIONS.report };

/** Lines describing what changed in a run since `seen`, oldest first; marks them seen. */
export function progressLines(run: RunView, seen: Set<string>): string[] {
  const agents = run.agents.flatMap(({ seq, label, phase, outcome, startedAt, endedAt }) => {
    const name = `agent #${seq} ${label} [${phase}]`;
    return [{ at: startedAt, text: `${name} started` }, ...(endedAt === undefined ? [] : [{ at: endedAt, text: `${name} ${outcome}` }])];
  });
  const lines = run.lines.map(({ at, kind, text }) => ({ at, text: kind === "phase" ? `phase ${text}` : text }));
  const out: string[] = [];
  for (const { at, text } of [...agents, ...lines].sort((a, b) => a.at.localeCompare(b.at))) {
    if (seen.has(at + text)) continue;
    seen.add(at + text);
    out.push(`${at.slice(11, 19)}  ${text}`);
  }
  return out;
}

function summary({ id, status, phase, agents, saved, error }: RunView): string {
  const running = agents.filter((agent) => agent.outcome === "running").length;
  return `run ${id}: ${status}${phase === undefined ? "" : `, phase ${phase}`}\n  agents: ${agents.length} started, ${running} running; session ${saved!.sessionId}; provider ${saved!.provider}\n${error === undefined ? "" : `  error: ${error}\n`}`;
}

async function askGpus(): Promise<number> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    for (;;) {
      const answer = (await terminal.question("How many GPUs may this run use at the same time? ")).trim();
      if (/^\d+$/.test(answer)) return Number(answer);
    }
  } finally {
    terminal.close();
  }
}

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<WebClientDeps> = {}): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: ALL });
  } catch (error) {
    ctx.err(`tack spur: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals: [command, ...ids] } = parsed;
  if (values.help || command === "help") {
    ctx.out(USAGE);
    return 0;
  }
  if (command === undefined) {
    ctx.err(USAGE);
    return 2;
  }
  try {
    return await perform(command, ids, values, ctx, deps);
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    ctx.err(`tack spur: ${error.message}\n`);
    return 1;
  }
}

type Values = ReturnType<typeof parseArgs<{ options: typeof ALL }>>["values"];

async function perform(command: string, ids: string[], values: Values, ctx: CommandContext, deps: WebClientDeps): Promise<number> {
  const { json, provider, session, title } = values;
  const run = ids[0]!;
  const say = (value: unknown, words: string): number => {
    ctx.out(json ? `${JSON.stringify(value, null, 2)}\n` : words);
    return 0;
  };
  const whole = (name: "agents" | "gpus" | "more-waves" | "window" | "every", least = 1): number | undefined => {
    const given = values[name];
    if (given === undefined) return undefined;
    if (!/^\d+$/.test(given) || Number(given) < least) throw new CommandError(`--${name} must be a whole number, ${least} or more (got "${given}")`);
    return Number(given);
  };
  const readArgs = (): Record<string, unknown> | undefined => {
    const file = values["args-file"];
    if (values.args !== undefined && file !== undefined) throw new CommandError("pass --args or --args-file, not both");
    const given = file === undefined ? values.args : readFileSync(resolve(deps.cwd, file), "utf8");
    if (given === undefined) return undefined;
    try {
      const args: unknown = JSON.parse(given);
      if (typeof args === "object" && args !== null && !Array.isArray(args)) return args as Record<string, unknown>;
    } catch (error) {
      throw new CommandError(`spur's args are not JSON: ${(error as Error).message}`);
    }
    throw new CommandError("spur's args must be a JSON object");
  };

  const reads = (OPTIONS as Record<string, object>)[command];
  if (reads === undefined) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
  const unread = Object.keys(values).filter((name) => !(name in COMMON) && !(name in reads));
  if (unread.length > 0) throw new CommandError(`${command} does not take ${unread.map((name) => `--${name}`).join(", ")}`);
  if (command === "run" && run !== undefined) throw new CommandError(`run takes no positional argument (got "${run}"); pass spur's args with --args or --args-file`);
  if (!["run", "stats", "report"].includes(command) && run === undefined) throw new CommandError(`${command} needs a run id`);

  if (command === "profile") {
    const journals = journalDirectory();
    if (!hasJournal(journals, run)) throw new CommandError(`no journal of run ${run}`);
    // The journal of the run that carried it on has all of it.
    const profile = profileOf(readJournal(journals, latest(journals, run)));
    return say(profile, `${renderProfile(profile)}${profile.advice.length > 0 ? `\nadvice of the chief:\n${profile.advice.map(describeAdvice).join("\n")}\n` : ""}`);
  }

  const workspace = resolve(deps.cwd, values.workspace ?? ".");
  const web = await connectWeb(ctx, deps, { probe: `${SPUR_API}?session=none`, plugin: "@tack/spur", url: values.url, start: !values["no-start"], cwd: workspace });
  const post = (action: string, body: object = {}) => webApi(deps, web, SPUR_API, { body: { action, run, ...body } });
  const view = async (id: string) => (await webApi(deps, web, SPUR_API, { query: { run: id } })).run as RunView;
  const follow = async (id: string): Promise<number> => {
    const seen = new Set<string>();
    for (;;) {
      const now = await view(id);
      if (!json) for (const line of progressLines(now, seen)) ctx.out(`${line}\n`);
      if (now.status !== "running") {
        say(now, `${summary(now)}${now.value ? `${JSON.stringify(now.value, null, 2)}\n` : ""}`);
        return now.status === "completed" ? 0 : 1;
      }
      await deps.sleep(5_000);
    }
  };
  const started = (answer: Record<string, unknown>, how: string): number | Promise<number> => {
    const { runId, sessionId, jobId } = answer;
    if (!json || !values.follow) {
      say({ ...answer, web: web.origin }, `${how} run ${runId} in session ${sessionId}${jobId ? ` (job ${jobId})` : ""}\n  watch it in ${web.origin}: open the session, or the Spur panel; or: tack spur status ${runId} --follow\n`);
    }
    return values.follow ? follow(String(runId)) : 0;
  };
  /** The runs named, or every one that is going; several also as one. */
  const named = async () => {
    const wanted = ids.length > 0 ? ids : ((await webApi(deps, web, SPUR_API)).runs as RunView[]).filter(({ status }) => status === "running").map(({ id }) => id);
    if (wanted.length === 0) throw new CommandError("no run is going; name one");
    return async () => {
      const runs = await Promise.all(wanted.map(view));
      const each = runs.map((one) => ({ title: `spur ${one.id.slice(0, 8)}`, run: one }));
      return runs.length === 1 ? each : [...each, { title: `All ${runs.length} runs`, run: together(runs) }];
    };
  };

  switch (command) {
    case "status": {
      if (values.follow) return follow(run);
      const now = await view(run);
      return say(now, `${summary(now)}${progressLines(now, new Set()).slice(-10).join("\n")}\n`);
    }
    case "stats": {
      const stats = (await (await named())()).map(({ title, run }) => ({ title, stats: runStats(run) }));
      if (stats.length === 1) return say(stats[0]!.stats, renderStats(stats[0]!.stats));
      return say(stats, stats.map(({ title, stats }) => `== ${title}\n${renderStats(stats)}`).join("\n"));
    }
    case "report": {
      const every = whole("every");
      const windowMin = whole("window") ?? every ?? 30;
      const look = await named();
      const stop = every === undefined ? undefined : sampleHost(loadDirectory());
      try {
        for (;;) {
          const runs = await look();
          const reports = runs.map(({ title, run }) => ({ title, report: runReport(run, readLoad(loadDirectory()), windowMin) }));
          const text = json ? `${JSON.stringify(reports, null, 2)}\n` : reports.map(({ title, report }) => renderReport(report, title)).join("\n");
          ctx.out(text);
          if (values.out !== undefined) writeFileSync(resolve(deps.cwd, values.out), text);
          if (every === undefined || !runs.some(({ run }) => run.status === "running")) return 0;
          await deps.sleep(every * 60_000);
        }
      } finally {
        stop?.();
      }
    }
    case "add": {
      const done = await post("add", { items: readArgs()?.items });
      return say(done, `${done.said}\n`);
    }
    case "pause": {
      if (values.immediate && values["after-steps"]) throw new CommandError("pick one pause mode: --immediate or --after-steps");
      const mode = values.immediate ? "immediate" : "after_steps";
      return say(await post("pause", { mode }), `paused ${run} (${mode}); run tack spur unpause ${run} to resume\n`);
    }
    case "unpause":
      return say(await post("unpause"), `resumed ${run}\n`);
    case "cancel":
    case "stop": {
      const picked = new Set(Object.keys(POLICIES).filter((name) => values[name as keyof typeof POLICIES]).concat(values.policy ?? []).map((name) => name.replaceAll("-", "_")));
      if (picked.size > 1) throw new CommandError(`pick one stop policy (got ${[...picked].join(", ")})`);
      const [policy = command === "stop" ? "after_steps" : "immediate"] = picked;
      if (policy === "immediate") return say(await post("cancel"), `cancelled ${run}\n`);
      const done = await (command === "cancel" && policy === "after_steps" ? post("end") : post("stop", { policy }));
      return say(done, `${run}: ${done.status ?? `stopping (${policy})`}; tack spur status ${run} --follow waits for it\n`);
    }
    case "resume":
      return started(await post("resume", { args: readArgs(), agents: whole("agents"), more_waves: whole("more-waves"), gpu_budget: whole("gpus", 0), provider }), "carrying on as");
    default: {
      if (session !== undefined && (values.workspace !== undefined || title !== undefined)) throw new CommandError("--session joins an existing session; --workspace and --title apply only to a new one");
      let args = readArgs();
      const agents = whole("agents");
      const gpus = whole("gpus", 0) ?? (gpuBudget(args) === "unasked" && process.stdin.isTTY ? await askGpus() : undefined);
      if (gpus !== undefined) args = withGpus(args, gpus);
      if (agents !== undefined) args = { ...args, agents };
      return started(await post("run", { ...(session === undefined ? { workspace, title } : { session }), args, provider }), "started spur:");
    }
  }
}
