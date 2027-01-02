/**
 * What the plugin that starts an agent wants beyond what DSH's workflow engine
 * can pass on: its model, how hard it thinks, the conversation it goes on in, that
 * it may only read, and to hear what became of it. Every agent is started under
 * a label; whoever provides the agent asks the event `AGENT_ORDER` with that
 * label (`ctx.bail`), and the plugin that knows the label answers.
 */
export const AGENT_ORDER = "tack/agent-order";

/** What an agent used. `cached` is the part of `input` that was read from the cache. */
export interface Tokens {
  input: number;
  cached: number;
  output: number;
}

/** What the calls of one tool, or of one kind of command, came to. */
export interface ToolUse {
  calls: number;
  failed: number;
  ms: number;
  /** Characters they printed; the engine may show the model fewer. */
  chars: number;
}

/** Where the time and the tokens of one agent went, one that was cut off included: names, times and sizes, never contents. */
export interface AgentProfile {
  ms: number;
  /** While at least one command or tool was running. The rest is the model: waiting for it, and its thinking and writing. */
  toolMs: number;
  /** Answers of the model. Each one reads the whole conversation so far. */
  requests: number;
  /** Requests that failed and were perhaps asked again. */
  lost: number;
  tokens: Tokens;
  /** Tokens the first request read, and the most that one read: how large the conversation began and became. */
  first: number;
  peak: number;
  tools: Record<string, ToolUse>;
}

export interface AgentEvent {
  type: "command" | "command_start" | "message" | "alive";
  text?: string;
}

export interface AgentOrder {
  /** Only a host-selected worktree, for this turn (including thread resume). */
  cwd?: string;
  /** Unsaid, the provider's own setting holds. */
  model?: string;
  /** Unsaid, or not offered by the model, the provider's own setting holds. */
  effort?: string;
  /** Go on in this conversation with these words. Where it does not open, the agent starts anew with its prompt. */
  resume?: {
    conversation: string;
    say: string;
    /** What it used until now was told by `spent` already, so that only what follows counts. Unsaid where it was cut off. */
    counted?: true;
  };
  /** It reads and changes nothing, whatever the provider's row allows. `unsandboxed`: its instructions hold it to that, and the provider's sandbox for readers, also one the row asks for, is not used. */
  readOnly?: true | "unsandboxed";
  /** The agent is at work: a command it ran, something it said, or only a sign of life. */
  heard?(event: AgentEvent): void;
  /** The conversation the agent is in; it can be resumed later. */
  started?(conversation: string): void;
  /** Once, at its end. */
  spent?(tokens: Tokens): void;
  /** Once, at its end, however it ended. It counts what this agent used itself, nothing of the conversation it went on in. */
  profiled?(profile: AgentProfile): void;
}

/** Minimum stall budget while a shell command is active: 4× the idle budget, at least 2 hours. */
export const COMMAND_STALL_MIN_MS = 2 * 3_600_000;

/**
 * Tracks liveness for one agent run using `AgentOrder.heard` events:
 * resets the idle clock on every event and extends the stall budget while
 * shell commands (`command_start` .. `command`) are in flight.
 */
export class ActivityTracker {
  private lastEventAt: number;
  private inCommand = 0;

  constructor(private readonly now: () => number = Date.now) {
    this.lastEventAt = now();
  }

  readonly heard = (event: AgentEvent): void => {
    this.lastEventAt = this.now();
    if (event.type === "command_start") this.inCommand += 1;
    else if (event.type === "command") this.inCommand = Math.max(0, this.inCommand - 1);
  };

  get lastAt(): number {
    return this.lastEventAt;
  }

  budgetMs(stallTimeoutMs: number): number {
    return this.inCommand > 0 ? Math.max(stallTimeoutMs * 4, COMMAND_STALL_MIN_MS) : stallTimeoutMs;
  }

  silentMs(at = this.now()): number {
    return at - this.lastEventAt;
  }

  /** Returns the exceeded budget in ms when silent past `budgetMs(stallTimeoutMs)`, else undefined. */
  stalled(stallTimeoutMs: number, at = this.now()): number | undefined {
    const budget = this.budgetMs(stallTimeoutMs);
    return this.silentMs(at) > budget ? budget : undefined;
  }
}
