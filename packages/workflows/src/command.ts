/**
 * `tack workflow`: start and follow saved workflows from a terminal.
 *
 * A run started here never runs on its own. It goes to `tack web`, which
 * opens a native session for it in the workspace (or joins `--session`), so
 * every run belongs to a conversation the browser lists. The Workflows panel
 * follows its phases and agents, and its return value arrives in that
 * conversation. When no `tack web` answers, this starts one in the
 * background (`--no-start` refuses instead) and logs in with its launch link,
 * as `tack agent login` would. The login is the same one: `$TACK_HOME/agent-auth.json`.
 *
 * Declared in package.json (`tack.commands.workflow`); Tack runs
 * `run(argv, context)` in its own process.
 */
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { listWorkflows } from "./catalog.js";
import { describeWorkflow } from "./host.js";
import type { RunView } from "./runs.js";

export interface CommandContext {
  home: string;
  out(text: string): void;
  err(text: string): void;
}

/** What the command reaches outside itself; tests replace each. */
export interface CommandDeps {
  fetch: typeof globalThis.fetch;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Start `tack web` in the background; returns the launch link it printed. */
  startWeb(home: string, cwd: string): Promise<string>;
  sleep(ms: number): Promise<void>;
}

const USAGE = `Usage: tack workflow <command> [options]

Start and follow saved workflows. Every run belongs to a session of \`tack web\`
(started in the background when none is running), so the browser's Workflows
panel and the session's conversation show it live.

Commands:
  list [--workspace <dir>]             the workflows a session in <dir> can run
  run <name> [options]                 start a workflow in a new session (or --session)
  status <run-id> [--follow]           a run's phase, agents and recent lines
  cancel <run-id>                      cancel a run started from a saved workflow

Options for run:
  --args <json>                        the workflow's args, a JSON object
  --args-file <file>                   the same, read from a file
  --workspace <dir>                    where the new session works (default: the current directory)
  --session <id>                       start the run in this existing session instead
  --title <title>                      the new session's title (default: "Workflow: <name>")
  --provider <provider>                subagent provider for agent() (default: the plugin's, normally codex)
  --follow                             stay and print progress until the run ends

Common options:
  --url <origin>                       the \`tack web\` origin (default: the last login, or TACK_WEB_URL)
  --no-start                           fail instead of starting \`tack web\` when none answers
  --json                               print JSON

Examples:
  tack workflow list
  tack workflow run autodev --args-file args.json --title "Atomiverse vs QE 7.6" --follow
  tack workflow status <run-id> --follow
`;

class CommandError extends Error {}

interface Connection {
  origin: string;
  cookie: string;
}

interface AuthState {
  default?: string;
  origins: Record<string, { cookie: string }>;
}

const authPath = (home: string) => join(home, "agent-auth.json");

function readAuth(home: string): AuthState {
  try {
    return { origins: {}, ...(JSON.parse(readFileSync(authPath(home), "utf8")) as Partial<AuthState>) };
  } catch {
    return { origins: {} };
  }
}

function writeAuth(home: string, state: AuthState): void {
  const path = authPath(home);
  const temporary = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
}

function originOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommandError(`not a URL: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CommandError(`not an http(s) URL: ${value}`);
  return url.origin;
}

/** Exchange a launch link for the owner cookie and remember it as the default login. */
async function login(home: string, deps: CommandDeps, launchUrl: string): Promise<Connection> {
  const origin = originOf(launchUrl);
  const response = await deps.fetch(launchUrl, { redirect: "manual" });
  const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]!).find(Boolean);
  if (response.status < 300 || response.status >= 400 || cookie === undefined) throw new CommandError(`the launch link of ${origin} was refused`);
  const state = readAuth(home);
  writeAuth(home, { ...state, default: origin, origins: { ...state.origins, [origin]: { cookie } } });
  return { origin, cookie };
}

/** Whether `tack web` at this origin answers the Workflows API with this login. */
async function answers(deps: CommandDeps, connection: Connection): Promise<boolean> {
  try {
    const response = await deps.fetch(`${connection.origin}/api/tack/workflows`, { headers: { cookie: connection.cookie, accept: "application/json" }, redirect: "manual" });
    return response.ok;
  } catch {
    return false;
  }
}

async function connect(home: string, deps: CommandDeps, options: { url?: string; start: boolean; workspace: string }, ctx: CommandContext): Promise<Connection> {
  const state = readAuth(home);
  const explicit = options.url ?? deps.env.TACK_WEB_URL;
  const origin = explicit !== undefined ? originOf(explicit) : state.default;
  const cookie = origin === undefined ? undefined : state.origins[origin]?.cookie;
  if (origin !== undefined && cookie !== undefined && (await answers(deps, { origin, cookie }))) return { origin, cookie };
  if (explicit !== undefined) throw new CommandError(`no logged-in \`tack web\` answers at ${origin}; run \`tack agent login <launch link>\` with the link it printed`);
  if (!options.start) throw new CommandError("no `tack web` answers; start one (`tack web`) and log in with `tack agent login <launch link>`, or drop --no-start");
  ctx.err("tack workflow: no `tack web` answers; starting one in the background\n");
  const connection = await login(home, deps, await deps.startWeb(home, options.workspace));
  if (!(await answers(deps, connection))) throw new CommandError(`the \`tack web\` just started at ${connection.origin} does not serve /api/tack/workflows (is @tack/workflows in its profile?)`);
  ctx.err(`tack workflow: \`tack web\` is serving ${connection.origin} (log: ${join(home, "web", "web.log")})\n`);
  return connection;
}

async function api(deps: CommandDeps, connection: Connection, init: { query?: Record<string, string>; body?: unknown }): Promise<Record<string, unknown>> {
  const url = new URL(`${connection.origin}/api/tack/workflows`);
  for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
  const response = await deps.fetch(url, {
    method: init.body === undefined ? "GET" : "POST",
    redirect: "manual",
    headers: { cookie: connection.cookie, accept: "application/json", ...(init.body !== undefined && { "content-type": "application/json" }) },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });
  let value: Record<string, unknown>;
  try {
    value = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new CommandError(`tack web answered HTTP ${response.status} without JSON`);
  }
  if (!response.ok) throw new CommandError(typeof value.error === "string" ? value.error : `tack web answered HTTP ${response.status}`);
  return value;
}

/** The default `startWeb`: `tack web --no-open` detached, its output in `$TACK_HOME/web/web.log`. */
export async function startWeb(home: string, cwd: string): Promise<string> {
  const dir = join(home, "web");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "web.log");
  const fd = openSync(log, "w");
  const bin = process.argv[1];
  if (bin === undefined) throw new CommandError("cannot tell where the tack executable is to start `tack web`");
  const child = spawn(process.execPath, [bin, "web", "--no-open"], { cwd, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  child.unref();
  writeFileSync(join(dir, "web.pid"), `${child.pid}\n`);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const link = /^dsh web: (\S+)$/mu.exec(text)?.[1];
    if (link !== undefined) return link;
    if (exited !== undefined) throw new CommandError(`\`tack web\` exited (code ${exited}) before serving; see ${log}`);
    await new Promise((settle) => setTimeout(settle, 500));
  }
  throw new CommandError(`\`tack web\` did not print its launch link within 3 minutes; see ${log}`);
}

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

function summary(run: RunView & { cancellable?: boolean }): string {
  const running = run.agents.filter((agent) => agent.outcome === "running").length;
  return [
    `run ${run.id}: ${run.name} — ${run.status}${run.phase === undefined ? "" : `, phase ${run.phase}`}`,
    `  agents: ${run.agents.length} started, ${running} running${run.saved === undefined ? "" : `; session ${run.saved.sessionId}; provider ${run.saved.provider}`}`,
    ...(run.error === undefined ? [] : [`  error: ${run.error}`]),
  ].join("\n");
}

async function follow(deps: CommandDeps, connection: Connection, runId: string, ctx: CommandContext, json: boolean): Promise<number> {
  const seen = new Set<string>();
  for (;;) {
    const run = (await api(deps, connection, { query: { run: runId } })).run as RunView;
    if (!json) for (const line of progressLines(run, seen)) ctx.out(`${line}\n`);
    if (run.status !== "running") {
      if (json) ctx.out(`${JSON.stringify(run, null, 2)}\n`);
      else {
        ctx.out(`${summary(run)}\n`);
        if (run.value !== undefined && run.value !== null) ctx.out(`${typeof run.value === "string" ? run.value : JSON.stringify(run.value, null, 2)}\n`);
      }
      return run.status === "completed" ? 0 : 1;
    }
    await deps.sleep(5_000);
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
    throw new CommandError(`the workflow args are not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new CommandError("the workflow args must be a JSON object");
  return parsed as Record<string, unknown>;
}

const defaultDeps = (): CommandDeps => ({
  fetch: globalThis.fetch,
  env: process.env,
  cwd: process.cwd(),
  startWeb,
  sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
});

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<CommandDeps> = {}): Promise<number> {
  const deps = { ...defaultDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        args: { type: "string" },
        "args-file": { type: "string" },
        workspace: { type: "string" },
        session: { type: "string" },
        title: { type: "string" },
        provider: { type: "string" },
        follow: { type: "boolean" },
        url: { type: "string" },
        "no-start": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    ctx.err(`tack workflow: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, target] = positionals;
  if (values.help || command === undefined || command === "help") {
    (command === undefined && !values.help ? ctx.err : ctx.out)(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }
  const workspace = resolve(deps.cwd, values.workspace ?? ".");
  const json = values.json === true;
  try {
    if (command === "list") {
      const workflows = listWorkflows(workspace).map(describeWorkflow);
      if (json) ctx.out(`${JSON.stringify({ cwd: workspace, workflows }, null, 2)}\n`);
      else for (const workflow of workflows) ctx.out(`${String(workflow.name).padEnd(24)} ${String(workflow.origin).padEnd(8)} ${String(workflow.description ?? workflow.problem ?? "")}\n`);
      return 0;
    }
    if (!["run", "status", "cancel"].includes(command)) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
    if (target === undefined) throw new CommandError(`${command} needs ${command === "run" ? "a workflow name" : "a run id"}`);
    const connection = await connect(ctx.home, deps, { ...(values.url !== undefined && { url: values.url }), start: values["no-start"] !== true, workspace }, ctx);
    if (command === "status") {
      if (values.follow) return await follow(deps, connection, target, ctx, json);
      const run = (await api(deps, connection, { query: { run: target } })).run as RunView;
      ctx.out(json ? `${JSON.stringify(run, null, 2)}\n` : `${summary(run)}\n${progressLines(run, new Set()).slice(-10).join("\n")}\n`);
      return 0;
    }
    if (command === "cancel") {
      await api(deps, connection, { body: { action: "cancel", run: target } });
      ctx.out(json ? `${JSON.stringify({ cancelled: target })}\n` : `cancelled ${target}\n`);
      return 0;
    }
    if (values.session !== undefined && (values.workspace !== undefined || values.title !== undefined)) throw new CommandError("--session joins an existing session; --workspace and --title apply only to a new one");
    const args = readArgs(values, deps.cwd);
    const started = await api(deps, connection, {
      body: {
        action: "run",
        name: target,
        ...(values.session !== undefined ? { session: values.session } : { workspace, ...(values.title !== undefined && { title: values.title }) }),
        ...(args !== undefined && { args }),
        ...(values.provider !== undefined && { provider: values.provider }),
      },
    });
    const receipt = { ...started, web: connection.origin };
    if (json && !values.follow) ctx.out(`${JSON.stringify(receipt, null, 2)}\n`);
    else if (!json) {
      ctx.out(`started ${target}: run ${String(started.runId)} in session ${String(started.sessionId)}${started.jobId === null ? "" : ` (job ${String(started.jobId)})`}\n`);
      ctx.out(`  watch it in ${connection.origin} → open the session, then the Workflows panel; or: tack workflow status ${String(started.runId)} --follow\n`);
    }
    return values.follow ? await follow(deps, connection, String(started.runId), ctx, json) : 0;
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    ctx.err(`tack workflow: ${error.message}\n`);
    return 1;
  }
}
