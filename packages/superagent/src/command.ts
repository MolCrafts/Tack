/**
 * `tack superagent`: drive the superagent that runs inside `tack web` from a
 * terminal: its state and tasks, enqueue an instruction on an issue or pull
 * request, pause, resume, retry and cancel. Every call goes to the owner API
 * (`/api/superagent`) of a logged-in `tack web`, reached (and started when
 * none answers) through @tack/devkit, so the browser's Superagent panel
 * shows the same tasks.
 *
 * Declared in package.json (`tack.commands.superagent`); Tack runs
 * `run(argv, context)` in its own process.
 */
import { parseArgs } from "node:util";
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, type WebClientDeps, webApi } from "@tack/devkit";

const API = "/api/superagent";

const USAGE = `Usage: tack superagent <command> [options]

The superagent: a long-running GitHub coding agent inside \`tack web\` (started
in the background when none is running). Its tasks are also in the browser's
Superagent panel.

Commands:
  status [<owner/repo#number>]                   the deployment and its tasks, or one task
  enqueue <owner/repo#number> <instruction...>    give it an instruction on an issue or PR
  pause | resume                                  stop or restart picking up new work
  retry <owner/repo#number>                       run a failed or stuck task again
  cancel <owner/repo#number>                      stop a task

Options:
  --driver <codex|claude>      with enqueue: the worker (default: the deployment's)
  --url <origin>               the \`tack web\` origin (default: the last login, or TACK_WEB_URL)
  --no-start                   fail instead of starting \`tack web\` when none answers
  --json                       print JSON
`;

interface TaskView {
  key: string;
  title: string;
  stage: string;
  driver: string;
  attempts: number;
  prNumber?: number;
  waitingOn?: unknown;
  live?: { attempt: number };
}

function parseKey(value: string | undefined): { repo: string; number: number } {
  const match = value === undefined ? null : /^([\w.-]+\/[\w.-]+)#(\d+)$/u.exec(value);
  if (match === null) throw new CommandError(`expected owner/repo#number, got ${value ?? "nothing"}`);
  return { repo: match[1]!, number: Number(match[2]) };
}

function taskLine(task: TaskView): string {
  const extra = [task.live === undefined ? "" : `running attempt ${task.live.attempt}`, task.prNumber === undefined ? "" : `PR #${task.prNumber}`, task.waitingOn === undefined ? "" : `waiting on ${JSON.stringify(task.waitingOn)}`].filter(Boolean).join(", ");
  return `${task.key.padEnd(32)} ${task.stage.padEnd(10)} ${task.driver.padEnd(7)} ${task.title}${extra === "" ? "" : `  (${extra})`}`;
}

export async function run(argv: string[], ctx: CommandContext, overrides: Partial<WebClientDeps> = {}): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...overrides };
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        driver: { type: "string" },
        url: { type: "string" },
        "no-start": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    ctx.err(`tack superagent: ${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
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
    if (!["status", "enqueue", "pause", "resume", "retry", "cancel"].includes(command)) throw new CommandError(`unknown command: ${command}\n${USAGE}`);
    let body: Record<string, unknown> | undefined;
    if (command === "enqueue") {
      const { repo, number } = parseKey(rest[0]);
      const instruction = rest.slice(1).join(" ").trim();
      if (instruction === "") throw new CommandError("enqueue needs an instruction after the task");
      if (values.driver !== undefined && values.driver !== "codex" && values.driver !== "claude") throw new CommandError("--driver must be codex or claude");
      body = { action: "enqueue", repo, number, instruction, ...(values.driver !== undefined && { driver: values.driver }) };
    } else if (command === "retry" || command === "cancel") {
      parseKey(rest[0]);
      body = { action: command, task: rest[0] };
    } else if (command === "pause" || command === "resume") body = { action: command };
    if (command === "status" && rest[0] !== undefined) parseKey(rest[0]);
    const connection = await connectWeb(ctx, deps, { probe: `${API}?waiting=1`, plugin: "@tack/superagent", ...(values.url !== undefined && { url: values.url }), start: values["no-start"] !== true, cwd: deps.cwd });
    if (body !== undefined) {
      const result = await webApi(deps, connection, API, { body });
      print(result, Object.entries(result).map(([key, value]) => `${key}: ${String(value)}`).join("\n"));
      return 0;
    }
    if (rest[0] !== undefined) {
      const { task } = (await webApi(deps, connection, API, { query: { task: rest[0] } })) as { task: TaskView };
      print(task, taskLine(task));
      return 0;
    }
    const snapshot = (await webApi(deps, connection, API)) as { paused: boolean; running: number; maxWorkers: number; config: { repos: string[] }; tasks: TaskView[] };
    print(snapshot, [
      `superagent at ${connection.origin}: ${snapshot.paused ? "paused" : "active"}, ${snapshot.running}/${snapshot.maxWorkers} workers busy; repos ${snapshot.config.repos.join(", ") || "none"}`,
      ...(snapshot.tasks.length === 0 ? ["no tasks"] : snapshot.tasks.map(taskLine)),
    ].join("\n"));
    return 0;
  } catch (error) {
    if (!(error instanceof CommandError)) throw error;
    ctx.err(`tack superagent: ${error.message}\n`);
    return 1;
  }
}
