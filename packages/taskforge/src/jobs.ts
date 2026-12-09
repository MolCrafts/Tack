/** Background CLI runs (blind attempts): `tf_blind` starts one and returns its id; `tf_blind_status` reads it. */
import { randomBytes } from "node:crypto";
import type { ProcResult } from "./proc.js";

export interface Job {
  id: string;
  label: string;
  state: "running" | "done";
  started_at: string;
  finished_at?: string;
  result?: ProcResult;
  /** Side facts recorded while the job runs (e.g. the completion alarm). */
  notes: Record<string, unknown>;
  done: Promise<void>;
  abort: AbortController;
}

export class Jobs {
  private readonly jobs = new Map<string, Job>();

  start(label: string, run: (signal: AbortSignal) => Promise<ProcResult>, now: () => Date = () => new Date()): Job {
    const abort = new AbortController();
    const job: Job = { id: `job-${randomBytes(4).toString("hex")}`, label, state: "running", started_at: now().toISOString(), notes: {}, done: Promise.resolve(), abort };
    job.done = run(abort.signal).then(
      (result) => {
        job.result = result;
      },
      (error: unknown) => {
        job.result = { code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error), timedOut: false };
      },
    ).finally(() => {
      job.state = "done";
      job.finished_at = now().toISOString();
    });
    this.jobs.set(job.id, job);
    return job;
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }
}
