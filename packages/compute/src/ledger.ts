/**
 * The compute ledger: one record per job, the only copy of what Tack knows
 * about its compute. The table has DSH's storage-domain `KvTable` shape;
 * `MemoryTable` stands in for tests and hosts without the storage domain; like
 * the domain it hands out the stored records themselves, which nobody may change.
 */
export type JobState = "submitting" | "queued" | "running" | "completed" | "failed" | "cancelled" | "lost";

export const TERMINAL: ReadonlySet<JobState> = new Set(["completed", "failed", "cancelled", "lost"]);

export interface ComputeJob {
  id: string;
  label: string;
  /** The DSH session the job belongs to. */
  sessionId: string;
  /** Who submitted it: a plugin name, or "agent" / "cli". */
  plugin: string;
  cluster: string;
  projectRoot: string;
  requestKey: string;
  spec: Record<string, unknown>;
  ref?: Record<string, unknown>;
  state: JobState;
  /** molq's own state words and diagnostic, as last seen. */
  rawState?: string;
  diagnostic?: unknown;
  exitCode?: number | null;
  error?: string;
  /** molq did not say whether it took the submission; it is asked again under the request key. */
  unconfirmed?: boolean;
  /** Since when molq has had no record of the job. */
  absentSince?: string;
  submittedAt: string;
  updatedAt: string;
  endedAt?: string;
  /** The DSH job that carries it in its session, while this process lives. */
  dshJobId?: string;
}

/** A job as lists carry it: of its spec only what it asked for, not the whole script and environment. `get` has all of it. */
export function listed(job: ComputeJob): ComputeJob {
  return { ...job, spec: job.spec.resources === undefined ? {} : { resources: job.spec.resources } };
}

export interface KvTable<V> {
  get(key: string): V | undefined;
  entries(): IterableIterator<[string, V]>;
  put(key: string, value: V): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export class MemoryTable<V> implements KvTable<V> {
  readonly map = new Map<string, V>();
  get(key: string) {
    return this.map.get(key);
  }
  entries() {
    return this.map.entries();
  }
  async put(key: string, value: V) {
    this.map.set(key, value);
  }
  async delete(key: string) {
    return this.map.delete(key);
  }
}

/** molq's snapshot state → the ledger's. */
export function stateOf(snapshot: { state?: unknown; terminal?: unknown }): JobState {
  const state = String(snapshot.state ?? "");
  if (state === "succeeded" || state === "completed") return "completed";
  if (state === "cancelled" || state === "canceled") return "cancelled";
  if (state === "lost") return "lost";
  if (state === "failed" || state === "timed_out" || state === "timeout") return "failed";
  if (state === "running" || state === "started") return "running";
  if (snapshot.terminal === true) return "failed";
  return "queued";
}
