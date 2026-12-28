/**
 * Codex through `codex app-server`, the way Symphony drives it: a thread
 * started or resumed with the workspace as cwd, then one turn after another on
 * it while the process stays up. The connection, the process and the
 * unattended answers are `@tack/harness/codex`; what is the superagent's own is
 * here: a worker's environment without the host's credentials, the sandbox that
 * enforces the access it is asked for, and an event for everything the
 * server sends, which the engine reads as "the worker is alive".
 */
import { AppServerProcess, type ThreadItem, type ThreadStartParams, type TurnStartParams } from "@tack/harness/codex";
import { workerEnv } from "../util/env.js";
import type { Access, OpenSpec, TurnResult, WorkerDriver, WorkerSession } from "./types.js";

const SANDBOX = { "read-only": "read-only", "workspace-write": "workspace-write", full: "danger-full-access" } as const satisfies Record<Access, ThreadStartParams["sandbox"]>;

class CodexSession implements WorkerSession {
  ref = "";
  resumed = false;

  constructor(
    private readonly process: AppServerProcess,
    private readonly spec: OpenSpec,
  ) {}

  async start(): Promise<void> {
    const { server } = this.process;
    await server.initialize({ name: "tack-superagent", title: "Tack Superagent", version: "0.1.0" });
    const { cwd, access, model, codex, resume } = this.spec;
    const settings: ThreadStartParams = {
      cwd,
      approvalPolicy: "never",
      sandbox: SANDBOX[access],
      ...(model !== undefined && { model }),
      ...(codex?.config !== undefined && { config: codex.config as ThreadStartParams["config"] }),
    };
    if (resume !== undefined) {
      try {
        this.ref = (await server.resumeThread({ threadId: resume, ...settings })).thread.id;
        this.resumed = true;
        return;
      } catch {
        // The thread is gone (another machine, pruned history): start fresh.
      }
    }
    this.ref = (await server.startThread({ ...settings, ephemeral: false })).thread.id;
  }

  async turn(text: string): Promise<TurnResult> {
    const { server } = this.process;
    const { cwd, access, codex, signal } = this.spec;
    const options: Pick<TurnStartParams, "sandboxPolicy"> =
      access === "workspace-write"
        ? { sandboxPolicy: { type: "workspaceWrite", writableRoots: [cwd], networkAccess: codex?.networkAccess ?? false, excludeTmpdirEnvVar: false, excludeSlashTmp: false } }
        : {};
    try {
      const { status, answer, lastMessage, error, turnUsage } = await server.runTurn([text], options, signal);
      const said = answer ?? lastMessage;
      return {
        status: status === "completed" || status === "interrupted" ? status : "failed",
        ...(said !== undefined && { answer: said }),
        ...(error !== undefined && { error: error.message }),
        ...(turnUsage !== undefined && { usage: { input: turnUsage.inputTokens, output: turnUsage.outputTokens } }),
      };
    } catch (error) {
      const { answer, lastMessage } = server.progress();
      const said = answer ?? lastMessage;
      return { ...(signal.aborted ? { status: "interrupted" } : { status: "failed", error: (error as Error).message }), ...(said !== undefined && { answer: said }) };
    }
  }

  close(): Promise<void> {
    return this.process.stop();
  }
}

/** What the engine's event log shows of an item. */
function report(item: ThreadItem, onEvent: OpenSpec["onEvent"]): void {
  if (item.type === "agentMessage") onEvent({ type: "message", text: item.text.slice(0, 500) });
  else if (item.type === "commandExecution") onEvent({ type: "command", text: item.command });
  else if (item.type === "fileChange") onEvent({ type: "file", text: item.changes.map((change) => change.path).join(", ") });
}

export class CodexDriver implements WorkerDriver {
  readonly name = "codex" as const;
  constructor(private readonly command: readonly string[]) {}

  async open(spec: OpenSpec): Promise<WorkerSession> {
    if (this.command.length === 0) throw new Error("codexCommand is empty");
    const process = new AppServerProcess(this.command, {
      cwd: spec.cwd,
      env: workerEnv(spec.env, "codex"),
      stderr: (text) => spec.onEvent({ type: "stderr", text: text.slice(0, 500) }),
      activity: () => spec.onEvent({ type: "turn" }),
      item: (event, item) => event === "completed" && report(item, spec.onEvent),
    });
    const session = new CodexSession(process, spec);
    try {
      await session.start();
    } catch (error) {
      await process.stop();
      throw new Error(`codex: cannot start app-server (${this.command.join(" ")}): ${(error as Error).message}`, { cause: error });
    }
    return session;
  }
}
