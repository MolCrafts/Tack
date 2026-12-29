/**
 * Worker drivers: a coding agent session in one workspace that can take
 * several turns and be resumed in a later attempt by its session ref.
 */
import type { Driver } from "../core/model.js";

export interface WorkerEvent {
  type: "message" | "command" | "file" | "turn" | "usage" | "stderr";
  text?: string;
}

/**
 * What a worker may do to the machine. A driver enforces what it is asked for
 * or refuses to open:
 *   read-only        reads; changes nothing, runs nothing that could
 *   workspace-write  also writes and runs commands, confined to `cwd` and the temporary directory
 *   full             no confinement: whatever this host's user may do
 */
export type Access = "read-only" | "workspace-write" | "full";

export interface OpenSpec {
  cwd: string;
  access: Access;
  /** Directories outside `cwd` a read-only worker is told to read from. */
  readDirs?: readonly string[];
  /** Resume this session (a Codex thread id, a Claude session id); falls back to a new one. */
  resume?: string;
  model?: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onEvent: (event: WorkerEvent) => void;
  /** Codex only: network inside the workspace-write sandbox, and settings passed on as they are. */
  codex?: { networkAccess: boolean; config?: Record<string, unknown> };
}

export interface TurnResult {
  status: "completed" | "failed" | "interrupted";
  answer?: string;
  error?: string;
  usage?: { input: number; output: number };
}

export interface WorkerSession {
  /** What to store to resume this session later. */
  readonly ref: string;
  /** True when `resume` was asked for and honoured. */
  readonly resumed: boolean;
  turn(text: string): Promise<TurnResult>;
  close(): Promise<void>;
}

export interface WorkerDriver {
  readonly name: Driver;
  /** Rejects when the CLI cannot start or cannot enforce `spec.access`. */
  open(spec: OpenSpec): Promise<WorkerSession>;
}
