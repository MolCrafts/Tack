/**
 * Claude Code through its official CLI in print mode, one process per turn:
 * `claude -p --output-format stream-json --verbose`, the prompt on stdin, the
 * workspace as cwd. The first turn gets a fresh `--session-id`; every later
 * turn, and a later attempt, passes `--resume` so the conversation continues.
 *
 * Access. `read-only` offers Claude Code its read tools alone and starts it in
 * its restricted mode: no shell, no editing, files only under the workspace and
 * `readDirs`, and none of the checkout's settings, hooks, MCP servers or
 * skills, which may be a stranger's. A CLI too old for these flags fails to
 * start rather than run with more. `full` skips permission prompts
 * (`--dangerously-skip-permissions`, with `IS_SANDBOX=1` so the CLI accepts it
 * as root inside a container): Claude Code has no sandbox of its own here, so
 * `workspace-write` is refused.
 *
 * It speaks to the installed CLI rather than through `@tack/harness`, whose Claude
 * Code session is one long process of the Agent SDK with the host's tools
 * mounted; a worker needs neither, and its login is the CLI's own.
 */
import { randomUUID } from "node:crypto";
import { runProcess } from "@tack/devkit";
import { workerEnv } from "../util/env.js";
import type { OpenSpec, TurnResult, WorkerDriver, WorkerSession } from "./types.js";

const READ_ONLY = [
  "--restricted",
  "--tools", "Read,Grep,Glob",
  "--disallowedTools", "Bash,Edit,Write,NotebookEdit,WebFetch,WebSearch,Task",
  "--permission-mode", "dontAsk",
  "--strict-mcp-config",
  "--disable-slash-commands",
];

function accessArgs(spec: OpenSpec): string[] {
  if (spec.access === "full") return ["--dangerously-skip-permissions"];
  return [...READ_ONLY, ...(spec.readDirs ?? []).flatMap((dir) => ["--add-dir", dir])];
}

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

  /** One process, one turn. An abort ends the CLI and everything it started. */
  private async once(text: string): Promise<TurnResult> {
    const { spec } = this;
    const argv = [
      ...this.command,
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      ...accessArgs(spec),
      ...(this.started ? ["--resume", this.ref] : ["--session-id", this.ref]),
      ...(spec.model !== undefined ? ["--model", spec.model] : []),
    ];
    const seen: { text?: string; result?: TurnResult } = {};
    const lines = lineReader((line) => this.read(line, seen));
    const said = (): Pick<TurnResult, "answer"> => (seen.text !== undefined ? { answer: seen.text } : {});
    try {
      const { code, stderr } = await runProcess(argv, {
        cwd: spec.cwd,
        env: workerEnv({ ...(spec.access === "full" && { IS_SANDBOX: "1" }), ...spec.env }, "claude"),
        input: text,
        signal: spec.signal,
        maxOutput: 4_000,
        onOutput: (chunk, stream) => (stream === "stdout" ? lines.push(chunk) : spec.onEvent({ type: "stderr", text: chunk.slice(0, 500) })),
      });
      lines.end();
      this.started = true;
      if (spec.signal.aborted) return { status: "interrupted", ...said() };
      return seen.result ?? { status: "failed", error: `claude exited with ${code} without a result: ${stderr.trim().slice(-500)}`, ...said() };
    } catch (error) {
      if (spec.signal.aborted) return { status: "interrupted", ...said() };
      return { status: "failed", error: `claude: cannot start ${this.command.join(" ")}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /** One line of the CLI's stream: events go out, `seen` collects what the turn comes to. */
  private read(line: string, seen: { text?: string; result?: TurnResult }): void {
    let message: StreamMessage;
    try {
      message = JSON.parse(line) as StreamMessage;
    } catch {
      return; // not a message
    }
    if (typeof message.session_id === "string" && message.session_id !== "") this.ref = message.session_id;
    if (message.type === "assistant") {
      for (const block of message.message?.content ?? []) {
        if (block.type === "text" && block.text !== undefined && block.text.trim() !== "") {
          seen.text = block.text;
          this.spec.onEvent({ type: "message", text: block.text.slice(0, 500) });
        } else if (block.type === "tool_use") {
          this.spec.onEvent({ type: block.name === "Bash" ? "command" : "file", text: block.name === "Bash" ? String(block.input?.command ?? "") : String(block.input?.file_path ?? block.name) });
        }
      }
    } else if (message.type === "result") {
      const usage = message.usage ? { usage: { input: message.usage.input_tokens ?? 0, output: message.usage.output_tokens ?? 0 } } : {};
      const answer = message.result ?? seen.text;
      seen.result = message.subtype === "success" && !message.is_error
        ? { status: "completed", ...(answer !== undefined && { answer: String(answer) }), ...usage }
        : { status: "failed", error: String(message.result ?? message.subtype ?? "error"), ...(seen.text !== undefined && { answer: seen.text }), ...usage };
    } else {
      this.spec.onEvent({ type: "turn" });
    }
  }

  async close(): Promise<void> {}
}

/** Whole lines out of pieces of a stream. */
function lineReader(onLine: (line: string) => void): { push(chunk: string): void; end(): void } {
  let rest = "";
  return {
    push(chunk) {
      const parts = (rest + chunk).split(/\r?\n/);
      rest = parts.pop() ?? "";
      parts.forEach(onLine);
    },
    end() {
      if (rest !== "") onLine(rest);
      rest = "";
    },
  };
}

export class ClaudeDriver implements WorkerDriver {
  readonly name = "claude" as const;
  private readonly command: readonly string[];

  constructor(options: ClaudeOptions = {}) {
    this.command = options.command ?? ["claude"];
  }

  async open(spec: OpenSpec): Promise<WorkerSession> {
    if (spec.access === "workspace-write") throw new Error("claude: cannot confine a worker to its workspace (Claude Code runs here without a sandbox)");
    return new ClaudeSession(this.command, spec);
  }
}
