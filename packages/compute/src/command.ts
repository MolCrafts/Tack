/**
 * `tack compute`: register the cluster once, and submit, list, follow and
 * cancel compute jobs. Registration writes molq's own global registry
 * (every session and process sees it) and `$TACK_HOME/compute.json`. Every
 * other command is a client of the ledger in `tack web` (@tack/devkit), so a
 * job submitted here is the same job the browser and the agents see. A job
 * belongs to `--session`, else `$TACK_SESSION_ID` (set for Tack's shell
 * workers), else a new session opened in the current directory.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, type WebClientDeps, webApi } from "@tack/devkit";
import { configPath, loadConfig, readConfigFile } from "./config.js";
import type { ComputeJob } from "./ledger.js";
import type { MolqRunner } from "./molq.js";
import { describe } from "./service.js";

const API = "/api/tack/compute";
/** A small answer that says the route is there: the jobs of no session, not the whole ledger. */
const PROBE = `${API}?session=none`;

/** The longest one request is held for `wait`, in seconds (the server's own limit). */
const HOLD_S = 50;
const RETRY_MS = 15_000;
/** Requests in a row that got no answer before `wait` gives up: five minutes, enough for `tack web` to restart. */
const LOST = 20;

const USAGE = `Usage: tack compute <command> [options]

Tack's one route to compute: molq to a registered cluster. Jobs live
in one ledger in \`tack web\` (started in the background when none answers);
each belongs to a session and shows there as a background job.

Commands:
  register --definition <cluster.json> [--molq <path>] [--extra]
                               register (or update) the cluster in molq's global
                               registry once, and make it the default; --extra
                               keeps the default and adds this one, for --cluster
  list [--all]                 this session's jobs (or every job)
  status <job>                 one job: state, diagnostic, results directory
  submit --label <l> [options] -- <argv...>
                               submit a job
  run [--cluster <name>] [--cpus N --memory-gib N --time-limit <s>] -- <argv...>
                               run a command there as if it ran here: starts in
                               this directory (which that machine must mount
                               too), with this environment (never secrets), its
                               output and its exit code; not in the ledger
  cancel <job>                 cancel a job
  delete <job...> | --session <id>
                               remove finished jobs from the ledger (all of a
                               session's with --session); staged results stay
  logs <job> [--stream stderr] read a job's output
  wait <job> [--timeout <s>]   wait until a job ends; exit 0 when it completed

Options for submit:
  --cluster <name>             default: the cluster in compute.json
  --cwd <dir>                  where the command starts (a cluster without images)
  --image <repo@sha256:...>    default: defaultImage in compute.json
  --mount <src>:<dst>          read-only mount (repeatable)
  --env KEY=VALUE              (repeatable)
  --gpus N --cpus N --memory-gib N --time-limit <seconds>
  --spec <file>                a full molq spec instead of argv and the above
  --project-root <dir>         molq project root (default: a fresh run directory)
  --request-key <key>          a retry with the same key finds the same job

Common options:
  --session <id>               the session the job belongs to (default: $TACK_SESSION_ID,
                               else a new session in the current directory)
  --url <origin>  --no-start  --json
`;

const row = (job: ComputeJob) => `${job.id}  ${job.state.padEnd(9)} ${job.cluster.padEnd(8)} ${job.sessionId.slice(0, 20).padEnd(20)} ${job.label}`;

async function register(ctx: CommandContext, values: Record<string, unknown>, runner?: MolqRunner): Promise<number> {
  const path = configPath();
  const current = readConfigFile(path);
  const definitionPath = (values.definition as string | undefined) ?? (current.definition as string | undefined);
  if (definitionPath === undefined) throw new CommandError("register needs --definition <cluster.json> (a molq cluster definition)");
  const definition = JSON.parse(readFileSync(resolve(definitionPath), "utf8")) as Record<string, unknown>;
  const name = definition.name;
  if (typeof name !== "string" || name === "") throw new CommandError(`${definitionPath} has no cluster name`);
  const next = { ...current, ...(values.molq !== undefined && { molq: values.molq }), clusters: { ...(current.clusters as Record<string, unknown> | undefined), [name]: { definition: resolve(definitionPath), scheduler: String(definition.scheduler) } }, ...(values.extra !== true && { cluster: name, definition: resolve(definitionPath) }) };
  const config = loadConfig(next);
  const { Molq } = await import("./molq.js");
  const molq = new Molq(() => config, runner);
  const found = await molq.clusterGet(name);
  let outcome: string;
  if (found.ok) {
    const revision = Number((found.result as { revision?: unknown }).revision);
    const reply = await molq.clusterUpdate(name, definition, revision);
    if (!reply.ok) throw new CommandError(`molq cluster update ${name}: ${reply.error?.message ?? "refused"}`);
    outcome = `updated ${name} (revision ${revision} → ${String((reply.result as { revision?: unknown }).revision ?? revision + 1)})`;
  } else {
    const reply = await molq.clusterRegister(definition);
    if (!reply.ok) throw new CommandError(`molq cluster register ${name}: ${reply.error?.message ?? "refused"}`);
    outcome = `registered ${name}`;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
  ctx.out(`${outcome} in molq's registry; ${values.extra === true ? `jobs go there with --cluster ${name}` : `it is Tack's default cluster`} (${path})\n`);
  return 0;
}

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<WebClientDeps> & { molq?: MolqRunner } = {}): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...overrides };
  const dash = argv.indexOf("--");
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const command_argv = dash === -1 ? [] : argv.slice(dash + 1);
  let parsed;
  try {
    parsed = parseArgs({
      args: head,
      allowPositionals: true,
      options: {
        definition: { type: "string" }, extra: { type: "boolean" }, cluster: { type: "string" }, cwd: { type: "string" }, molq: { type: "string" },
        label: { type: "string" }, image: { type: "string" }, mount: { type: "string", multiple: true }, env: { type: "string", multiple: true },
        gpus: { type: "string" }, cpus: { type: "string" }, "memory-gib": { type: "string" }, "time-limit": { type: "string" },
        spec: { type: "string" }, "project-root": { type: "string" }, "request-key": { type: "string" },
        stream: { type: "string" }, timeout: { type: "string" }, all: { type: "boolean" },
        session: { type: "string" }, url: { type: "string" }, "no-start": { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    ctx.err(`tack compute: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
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
  const json = values.json === true;
  const print = (value: unknown, text: string) => ctx.out(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
  try {
    if (command === "register") return await register(ctx, values, overrides.molq);
    if (!["list", "status", "submit", "run", "cancel", "delete", "logs", "wait"].includes(command)) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
    if (["status", "cancel", "logs", "wait"].includes(command) && target === undefined) throw new CommandError(`${command} needs a job id`);
    if (command === "delete" && positionals.length < 2 && values.session === undefined) throw new CommandError("delete needs job ids, or --session <id>");
    const session = values.session ?? deps.env.TACK_SESSION_ID;
    let body: Record<string, unknown> | undefined;
    const number = (flag: string, value: string | undefined) => {
      if (value === undefined) return undefined;
      const parsedNumber = Number(value);
      if (!Number.isFinite(parsedNumber) || parsedNumber < 0) throw new CommandError(`${flag} must be a number`);
      return parsedNumber;
    };
    if (command === "run") {
      if (command_argv.length === 0) throw new CommandError("run needs the command after --");
      const cpus = number("--cpus", values.cpus), memoryGib = number("--memory-gib", values["memory-gib"]), timeLimitSeconds = number("--time-limit", values["time-limit"]);
      const { foreground } = await import("./foreground.js");
      const result = await foreground({ argv: command_argv, cwd: resolve(deps.cwd, values.cwd ?? "."), ...(values.cluster !== undefined && { cluster: values.cluster }), ...(cpus !== undefined && { cpus }), ...(memoryGib !== undefined && { memoryGib }), ...(timeLimitSeconds !== undefined && { timeLimitSeconds }) }, overrides.molq);
      return result.exit;
    }
    if (command === "submit") {
      if (values.label === undefined) throw new CommandError("submit needs --label");
      if (values.spec === undefined && command_argv.length === 0) throw new CommandError("submit needs the command after --, or --spec <file>");
      const mounts = (values.mount ?? []).map((value) => {
        const at = value.lastIndexOf(":");
        if (at <= 0) throw new CommandError(`--mount takes <source>:<target>, got ${value}`);
        return { source: resolve(deps.cwd, value.slice(0, at)), target: value.slice(at + 1) };
      });
      const env = Object.fromEntries((values.env ?? []).map((value) => {
        const at = value.indexOf("=");
        if (at <= 0) throw new CommandError(`--env takes KEY=VALUE, got ${value}`);
        return [value.slice(0, at), value.slice(at + 1)];
      }));
      const gpus = number("--gpus", values.gpus), cpus = number("--cpus", values.cpus), memory = number("--memory-gib", values["memory-gib"]), limit = number("--time-limit", values["time-limit"]);
      body = {
        action: "submit",
        label: values.label,
        ...(session !== undefined ? { session } : { workspace: deps.cwd }),
        ...(command_argv.length > 0 && { argv: command_argv }),
        ...(values.spec !== undefined && { spec: JSON.parse(readFileSync(resolve(deps.cwd, values.spec), "utf8")) as unknown }),
        ...(values.cluster !== undefined && { cluster: values.cluster }),
        ...(values.cwd !== undefined && { cwd: resolve(deps.cwd, values.cwd) }),
        ...(values.image !== undefined && { image: values.image }),
        ...(mounts.length > 0 && { mounts }),
        ...(Object.keys(env).length > 0 && { env }),
        ...(gpus !== undefined && { gpus }), ...(cpus !== undefined && { cpus }), ...(memory !== undefined && { memory_gib: memory }), ...(limit !== undefined && { time_limit_seconds: limit }),
        ...(values["project-root"] !== undefined && { project_root: resolve(deps.cwd, values["project-root"]) }),
        ...(values["request-key"] !== undefined && { request_key: values["request-key"] }),
        plugin: deps.env.TACK_SESSION_ID !== undefined && values.session === undefined ? "worker" : "cli",
      };
    }
    const connection = await connectWeb(ctx, deps, { probe: PROBE, plugin: "@tack/compute", ...(values.url !== undefined && { url: values.url }), start: values["no-start"] !== true, cwd: deps.cwd });
    if (command === "submit") {
      const { job } = (await webApi(deps, connection, API, { body })) as { job: ComputeJob };
      print(job, `${describe(job)}\nsession ${job.sessionId}${job.dshJobId === undefined ? "" : `, background job ${job.dshJobId}`}`);
      return job.state === "failed" ? 1 : 0;
    }
    if (command === "list") {
      const query: Record<string, string> = values.all === true || session === undefined ? {} : { session };
      const { jobs } = (await webApi(deps, connection, API, { query })) as { jobs: ComputeJob[] };
      print(jobs, jobs.length === 0 ? "no compute jobs" : jobs.map(row).join("\n"));
      return 0;
    }
    if (command === "status") {
      const { job } = (await webApi(deps, connection, API, { query: { job: target! } })) as { job: ComputeJob };
      print(job, describe(job));
      return 0;
    }
    if (command === "cancel") {
      const { job } = (await webApi(deps, connection, API, { body: { action: "cancel", job: target } })) as { job: ComputeJob };
      print(job, describe(job));
      return 0;
    }
    if (command === "delete") {
      const ids = positionals.slice(1);
      const result = (await webApi(deps, connection, API, { body: { action: "delete", ...(ids.length > 0 ? { jobs: ids } : { session: values.session }) } })) as { deleted: string[]; refused: { id: string; reason: string }[] };
      print(result, [`deleted ${result.deleted.length} job${result.deleted.length === 1 ? "" : "s"}${result.deleted.length > 0 ? `: ${result.deleted.join(" ")}` : ""}`, ...result.refused.map((r) => `kept ${r.id}: ${r.reason}`)].join("\n"));
      return result.refused.length > 0 ? 1 : 0;
    }
    if (command === "logs") {
      const { text } = (await webApi(deps, connection, API, { body: { action: "logs", job: target, stream: values.stream === "stderr" ? "stderr" : "stdout" } })) as { text: string };
      ctx.out(text.endsWith("\n") ? text : `${text}\n`);
      return 0;
    }
    const deadline = Date.now() + (number("--timeout", values.timeout) ?? Number.POSITIVE_INFINITY) * 1000;
    let lost = 0;
    for (;;) {
      // The server holds the request until the job ends, so its end is known at once.
      const asked = Date.now();
      const hold = Math.max(0, Math.min(HOLD_S, Math.ceil((deadline - asked) / 1000)));
      let job: ComputeJob;
      try {
        ({ job } = (await webApi(deps, connection, API, { query: { job: target!, ...(hold > 0 && { wait: String(hold) }) } })) as { job: ComputeJob });
        lost = 0;
      } catch (error) {
        // No answer at all: `tack web` is restarting, or something between dropped the connection. An answer that refuses is final.
        if (error instanceof CommandError) throw error;
        lost += 1;
        if (lost >= LOST || Date.now() >= deadline) throw new CommandError(`lost \`tack web\` at ${connection.origin} while waiting for ${target!}; the job goes on (${error instanceof Error ? error.message : String(error)})`);
        await deps.sleep(Math.min(RETRY_MS, deadline - Date.now()));
        continue;
      }
      if (["completed", "failed", "cancelled", "lost"].includes(job.state) || Date.now() >= deadline) {
        print(job, describe(job));
        return job.state === "completed" ? 0 : job.state === "failed" || job.state === "cancelled" || job.state === "lost" ? 1 : 3;
      }
      // Answered at once with the job unfinished: an older server that does not hold requests.
      if (Date.now() - asked < 1000) await deps.sleep(Math.min(RETRY_MS, deadline - Date.now()));
    }
  } catch (error) {
    if (command !== "run" && !(error instanceof CommandError) && !(error instanceof SyntaxError)) throw error;
    ctx.err(`tack compute: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
