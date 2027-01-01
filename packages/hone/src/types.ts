/**
 * Core types for `@tack/hone`: single-component performance optimization with
 * parallel exploration, a shared agent message board, and an immutable external
 * verifier (inspired by arXiv:2612.15283v1).
 */

export type HoneStatus = "running" | "paused" | "completed" | "stopped" | "failed";

export interface SystemScore {
  name: string;
  atoms?: string;
  /** Speedup relative to the reference oracle (e.g. 4.32 means 4.32x OpenMM). */
  ratio: number;
  /** Baseline ratio before this run began. */
  baseline?: number;
  /** Absolute throughput readout (e.g. "5,702 ns/day"). */
  throughput?: string;
  /** Agents do not tune on it: it does not count in the score, and only the full judgement times it. */
  holdout?: boolean;
  /** Set when it was timed on another device than the scored systems. */
  device?: string;
}

export interface PhysicsCheck {
  name: string;
  /** Percentage of the allowed error budget consumed (0..100+); >100 fails. */
  marginPct: number;
  /** Human-readable measured value or limit (e.g. "0.0096 kcal/mol/atom/ns"). */
  detail?: string;
  ok: boolean;
}

/** What an agent that did not write the change says of it. */
export interface Review {
  /** The work it no longer does, and why it may. */
  saved: string;
  tried: string;
  findings: string[];
}

export interface HoneVersion {
  id: string;
  /** Elapsed agent-work hours when this version was verified. */
  hours: number;
  /** Geometric mean of system speedups vs reference oracle. */
  score: number;
  /** Whether the immutable verifier accepted this version under its protocol. */
  ok: boolean;
  /** Whether this version achieved a new all-time best on the frontier. */
  frontier: boolean;
  /** Highest accuracy margin percentage consumed across all physics checks. */
  marginPct: number;
  /** Verifier protocol version that judged this submission (e.g. 1, 2). */
  protocol: number;
  /** The round that made it; 0 is the start. */
  round: number;
  /** If a newer protocol invalidated an earlier submission. */
  invalidatedBy?: number;
  commit?: string;
  author: string;
  title: string;
  note: string;
  parents: string[];
  systems: SystemScore[];
  checks: PhysicsCheck[];
  /** Judged at full length, with the holdout: the start and the last version are. */
  full: boolean;
  /** For which inputs it gains, in its author's words. */
  scope?: string;
  review?: string;
  at: string;
}

export type BoardKind = "breakthrough" | "dead_end" | "bottleneck" | "combined";

export interface BoardPost {
  id: string;
  kind: BoardKind;
  version?: string;
  agent: string;
  hours: number;
  text: string;
  at: string;
}

export interface VerifierProtocol {
  version: number;
  /** SHA-256 of all files of the locked copy. */
  digest: string;
  /** The locked copy, beside the run's records. */
  dir: string;
  /** Runs in `dir`; its environment names what it judges (`runVerifier`). */
  command: string;
  /** Separate GPU / compute target description (e.g. "NVIDIA L40S · molq"). */
  device: string;
  /** Reference oracle name (e.g. "OpenMM"). */
  oracle: string;
  /** Physics invariant specifications displayed to maintainers. */
  invariants: { name: string; limit: string }[];
  holdoutScope?: string;
  changelog?: string;
  updatedAt: string;
}

/** What bounds a run. */
export interface HoneSettings {
  rounds: number;
  /** No new round after so many hours. */
  hours: number;
  /** Rounds in a row that may gain less than `minGain`. */
  patience: number;
  minGain: number;
  /** How often an agent may mend what the verifier refused. */
  repairs: number;
  agentMinutes: number;
  verifierMinutes: number;
  /** A change of speed this small is no change. */
  noise: number;
  /** The part of a gain that the holdout must have too. */
  carry: number;
  /** Why the verifier times on one device only; empty if it does not. */
  oneDevice: string;
  effort?: string;
  /** How to build, test and time here, for every agent. */
  notes: string;
}

export const DEFAULTS: HoneSettings = { rounds: 6, hours: 24, patience: 2, minGain: 0.01, repairs: 2, agentMinutes: 240, verifierMinutes: 120, noise: 0.02, carry: 0.5, oneDevice: "", notes: "" };

export interface HoneRun {
  id: string;
  /** Target component name (e.g. "md/acemd-engine" or "potential/lj-cuda"). */
  target: string;
  goal: string;
  sessionId: string;
  cwd: string;
  provider: string;
  status: HoneStatus;
  /** What it does now, or why it ended. */
  stage: string;
  round: number;
  /** The commit it began at. */
  base: string;
  /** The branch that holds its best version. */
  branch: string;
  settings: HoneSettings;
  agents: { active: number; max: number };
  baselineScore: number;
  bestScore: number;
  bestVersionId?: string;
  promotedVersionId?: string;
  startedAt: string;
  updatedAt: string;
  verifier: VerifierProtocol;
  versions: HoneVersion[];
  board: BoardPost[];
}

export interface HoneConfig {
  provider: string;
  persist: boolean;
}

export function parseHoneConfig(row: Partial<HoneConfig>): HoneConfig {
  return {
    provider: typeof row.provider === "string" && row.provider.trim() ? row.provider.trim() : "codex",
    persist: row.persist ?? true,
  };
}
