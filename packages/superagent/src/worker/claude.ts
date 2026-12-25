/**
 * Claude Code through its official CLI in print mode, one process per turn:
 * `claude -p --output-format stream-json --verbose`, the prompt on stdin, the
 * workspace as cwd. The first turn gets a fresh `--session-id`; every later
 * turn, and a later attempt, passes `--resume` so the conversation continues.
 * Unattended: permission prompts are skipped (`--dangerously-skip-permissions`,
 * with `IS_SANDBOX=1` so the CLI accepts it as root inside a container).
 *
 * It speaks to the installed CLI rather than through `@tack/harness`, whose Claude
 * Code session is one long process of the Agent SDK with the host's tools
 * mounted; a worker needs neither, and its login is the CLI's own.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { workerEnv } from "../util/exec.js";
import type { OpenSpec, TurnResult, WorkerDriver, WorkerSession } from "./types.js";

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: { command?: string; file_path?: string };
}

/** The fields of `--output-format stream-json` messages this driver reads. */
interface StreamMessage {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  result?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
  message?: { content?: ContentBlock[] };
}

export interface ClaudeOptions {
  /** argv prefix for the CLI (default `["claude"]`). */
  command?: readonly string[];
}

class ClaudeSession implements WorkerSession {
  ref: string;
  readonly resumed: boolean;
  private started: boolean;

  constructor(
    private readonly command: readonly string[],
    private readonly spec: OpenSpec,
  ) {
    this.ref = spec.resume ?? randomUUID();
    this.resumed = spec.resume !== undefined;
    this.started = spec.resume !== undefined;
  }

  async turn(text: string): Promise<TurnResult> {
    const outcome = await this.once(text);
    // A session that no longer exists (another machine, pruned history): start a new one.
    if (outcome.status === "failed" && this.resumed && /no conversation found/i.test(outcome.error ?? "")) {
      this.ref = randomUUID();
      this.started = false;
      return this.once(text);
    }
    return outcome;
  }

  private once(text: string): Promise<TurnResult> {
    const [cmd, ...prefix] = this.command;
    const args = [
      ...prefix,
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      ...(this.started ? ["--resume", this.ref] : ["--session-id", this.ref]),
      ...(this.spec.model !== undefined ? ["--model", this.spec.model] : []),
    ];
    return new Promise((resolve) => {
      const child = spawn(cmd!, args, { cwd: this.spec.cwd, env: workerEnv({ IS_SANDBOX: "1", ...this.spec.env }), stdio: ["pipe", "pipe", "pipe"] });
      let lastText: string | undefined;
      let result: TurnResult | undefined;
      let stderr = "";
      const onAbort = (): void => void child.kill("SIGTERM");
      this.spec.signal.addEventListener("abort", onAbort, { once: true });
      child.stderr.on("data", (d: Buffer) => {
        stderr = (stderr + d.toString()).slice(-4000);
        this.spec.onEvent({ type: "stderr", text: d.toString().slice(0, 500) });
      });
      createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
        let message: StreamMessage;
        try {
          message = JSON.parse(line) as StreamMessage;
        } catch {
          return;
        }
        if (typeof message.session_id === "string" && message.session_id !== "") this.ref = message.session_id;
        if (message.type === "assistant") {
          for (const block of message.message?.content ?? []) {
            if (block.type === "text" && block.text !== undefined && block.text.trim() !== "") {
              lastText = block.text;
              this.spec.onEvent({ type: "message", text: block.text.slice(0, 500) });
            } else if (block.type === "tool_use") {
              this.spec.onEvent({ type: block.name === "Bash" ? "command" : "file", text: block.name === "Bash" ? String(block.input?.command ?? "") : String(block.input?.file_path ?? block.name) });
            }
          }
        } else if (message.type === "result") {
          const usage = message.usage ? { input: message.usage.input_tokens ?? 0, output: message.usage.output_tokens ?? 0 } : undefined;
          result = message.subtype === "success" && !message.is_error
            ? { status: "completed", ...((message.result ?? lastText) !== undefined && { answer: String(message.result ?? lastText) }), ...(usage && { usage }) }
            : { status: "failed", error: String(message.result ?? message.subtype ?? "error"), ...(lastText !== undefined && { answer: lastText }), ...(usage && { usage }) };
        } else {
          this.spec.onEvent({ type: "turn" });
        }
      });
      child.on("error", (error) => {
        this.spec.signal.removeEventListener("abort", onAbort);
        resolve({ status: "failed", error: `claude: cannot start ${this.command.join(" ")}: ${error.message}` });
      });
      child.on("close", (code) => {
        this.spec.signal.removeEventListener("abort", onAbort);
        this.started = true;
        if (this.spec.signal.aborted) return resolve({ status: "interrupted", ...(lastText !== undefined && { answer: lastText }) });
        resolve(result ?? { status: "failed", error: `claude exited with ${code} without a result: ${stderr.trim().slice(-500)}`, ...(lastText !== undefined && { answer: lastText }) });
      });
      // A CLI that exits before reading the prompt closes the pipe; "close" reports the outcome.
      child.stdin.on("error", () => {});
      child.stdin.end(text);
    });
  }

  async close(): Promise<void> {}
}

export class ClaudeDriver implements WorkerDriver {
  readonly name = "claude" as const;
  private readonly command: readonly string[];

  constructor(options: ClaudeOptions = {}) {
    this.command = options.command ?? ["claude"];
  }

  async open(spec: OpenSpec): Promise<WorkerSession> {
    return new ClaudeSession(this.command, spec);
  }
}
