/**
 * Worker drivers: a coding agent session in one workspace that can take
 * several turns and be resumed in a later attempt by its session ref.
 */
import type { Driver } from "../core/model.js";

export interface WorkerEvent {
  type: "message" | "command" | "file" | "turn" | "usage" | "stderr";
  text?: string;
}

export interface OpenSpec {
  cwd: string;
  /** Resume this session (a Codex thread id, a Claude session id); falls back to a new one. */
  resume?: string;
  model?: string;
  env: Record<string, string>;
  signal: AbortSignal;
  onEvent: (event: WorkerEvent) => void;
  codex?: { sandbox: string; networkAccess: boolean; config?: Record<string, unknown> };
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
  open(spec: OpenSpec): Promise<WorkerSession>;
}
