/**
 * `tack compute`: register the cluster once, and look after the ledger of the
 * jobs Tack's own plugins ran. Registration writes molq's global registry
 * (every session and process sees it) and `$TACK_HOME/compute.json`. Jobs are
 * submitted, followed and awaited with molq itself. The other commands are
 * clients of the ledger in `tack web` (@tack/devkit).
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

const USAGE = `Usage: tack compute <command> [options]

Jobs go to a registered cluster with molq, and only with molq:
  molq --config $TACK_HOME/molq.json job submit <cluster> --project-root <project>/.tack ...
(\`tack web\` keeps the molq service that file names; agents get the exact
commands from compute_guide.)

Commands:
  register --definition <cluster.json> [--molq <path>] [--extra]
                               register (or update) the cluster in molq's global
                               registry once, and make it the default; --extra
                               keeps the default and adds this one
  list [--all]                 the jobs Tack's plugins ran for this session (or all)
  status <job>                 one job: state, diagnostic, results directory
  cancel <job>                 cancel a job
  delete <job...> | --session <id>
                               remove finished jobs from the ledger (all of a
                               session's with --session); staged results stay
  logs <job> [--stream stderr] read a job's output

Options:
  --session <id>               default: $TACK_SESSION_ID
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
  ctx.out(`${outcome} in molq's registry; ${values.extra === true ? `jobs may name ${name}` : `it is Tack's default cluster`} (${path})\n`);
  return 0;
}

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<WebClientDeps> & { molq?: MolqRunner } = {}): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        definition: { type: "string" }, extra: { type: "boolean" }, molq: { type: "string" },
        stream: { type: "string" }, all: { type: "boolean" },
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
    if (!["list", "status", "cancel", "delete", "logs"].includes(command)) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
    if (["status", "cancel", "logs"].includes(command) && target === undefined) throw new CommandError(`${command} needs a job id`);
    if (command === "delete" && positionals.length < 2 && values.session === undefined) throw new CommandError("delete needs job ids, or --session <id>");
    const session = values.session ?? deps.env.TACK_SESSION_ID;
    const connection = await connectWeb(ctx, deps, { probe: PROBE, plugin: "@tack/compute", ...(values.url !== undefined && { url: values.url }), start: values["no-start"] !== true, cwd: deps.cwd });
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
    const { text } = (await webApi(deps, connection, API, { body: { action: "logs", job: target, stream: values.stream === "stderr" ? "stderr" : "stdout" } })) as { text: string };
    ctx.out(text.endsWith("\n") ? text : `${text}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof CommandError) && !(error instanceof SyntaxError)) throw error;
    ctx.err(`tack compute: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
