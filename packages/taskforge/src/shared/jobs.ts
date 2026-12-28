/**
 * Every molq job the plugin submits, recorded under `<stateDir>/jobs/`, and the
 * notices that tell a session about them. The watcher (`watch.ts`) moves each
 * record to a terminal state; what happens then depends on its kind:
 *
 *   compute   — results are copied where the agent asked; one notice per group
 *   solver    — the round's outputs and agent logs are kept; its verifier job is submitted
 *   verifier  — the reward is read; when every round of a batch is graded, one notice
 *
 * What a task needs later is in the task: a handled job and a delivered notice
 * are only read again to list a task's earlier computations, so old ones may
 * be deleted.
 */
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { TaskforgeConfig } from "./config.js";
import { jobFacts, submitJob, type JobFacts } from "./molq.js";
import { readJson, writeJson } from "./task.js";

export type JobKind = "compute" | "solver" | "verifier";

export interface RoundRef {
  /** The round's own id: its directory name is used again once its package has changed. Absent on older records. */
  id?: string;
  version: number;
  /** `blind` (an agent solves) or `oracle` (the reference solution runs). */
  mode: "blind" | "oracle";
  batch: string;
  index: number;
  dir: string;
}

export interface JobRecord {
  /** The job's id here: molq's run id, or the compute ledger's id when it was held for a place on submission. */
  runId: string;
  ref: Record<string, unknown>;
  kind: JobKind;
  task: string;
  projectRoot: string;
  name: string;
  submittedAt: string;
  sessionId?: string;
  group?: string;
  shard?: { index: number; count: number };
  resultsDir?: string;
  round?: RoundRef;
  /** What the job ran, for the record (secrets never stored). */
  summary: Record<string, unknown>;
  facts?: JobFacts;
  settledAt?: string;
  handled?: boolean;
  /** solver: how many times its verifier job was refused (part of the next request's key). */
  verifierRefused?: number;
  /** How many times settling it failed (watch.ts gives up after a while). */
  settleAttempts?: number;
  /** How many passes in a row the compute ledger did not have it. */
  missedPasses?: number;
  copiedTo?: string;
}

export interface Notice {
  id: string;
  sessionId: string;
  task: string;
  text: string;
  createdAt: string;
  deliveredAt?: string;
}

const jobsDir = (config: TaskforgeConfig) => join(config.stateDir, "jobs");
const noticesDir = (config: TaskforgeConfig) => join(config.stateDir, "notices");

export function saveJob(config: TaskforgeConfig, record: JobRecord): void {
  writeJson(join(jobsDir(config), `${record.runId}.json`), record);
}

export function loadJob(config: TaskforgeConfig, runId: string): JobRecord | undefined {
  return readJson<JobRecord>(join(jobsDir(config), `${runId}.json`));
}

export function allJobs(config: TaskforgeConfig): JobRecord[] {
  const dir = jobsDir(config);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => readJson<JobRecord>(join(dir, name))).filter((job): job is JobRecord => job !== undefined);
}

/**
 * Records that will not change again (handled jobs, delivered notices), by
 * path. The watcher passes every few seconds and these files only accumulate,
 * so each is read once per process.
 */
const closed = new Set<string>();

function openRecords<T>(dir: string, isClosed: (record: T) => boolean): T[] {
  if (!existsSync(dir)) return [];
  const open: T[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (!name.endsWith(".json") || closed.has(path)) continue;
    const record = readJson<T>(path);
    if (record === undefined) continue;
    if (isClosed(record)) closed.add(path);
    else open.push(record);
  }
  return open;
}

/** The jobs the watcher still has to move forward. */
export function unhandledJobs(config: TaskforgeConfig): JobRecord[] {
  return openRecords<JobRecord>(jobsDir(config), (job) => job.handled === true);
}

export function runDirectory(job: Pick<JobRecord, "projectRoot" | "runId" | "ref">): string {
  return join(job.projectRoot, ".molq", "jobs", typeof job.ref.run_id === "string" ? job.ref.run_id : job.runId);
}

/** Submit one job spec and record it; throws with molq's own error when refused. The same `requestKey` again returns the same job. */
export async function submit(
  config: TaskforgeConfig,
  base: Omit<JobRecord, "runId" | "ref" | "submittedAt" | "facts">,
  spec: Record<string, unknown>,
  requestKey = `q-${randomUUID()}`,
): Promise<JobRecord> {
  mkdirSync(base.projectRoot, { recursive: true });
  const reply = await submitJob(config, base.projectRoot, spec, requestKey, { label: base.name, task: base.task, ...(base.sessionId !== undefined && { harnessSessionId: base.sessionId }) });
  const ref = reply.result?.ref as Record<string, unknown> | undefined;
  const runId = ref?.run_id;
  if (!reply.ok || ref === undefined || typeof runId !== "string") {
    throw new Error(`molq refused the ${base.kind} job ${base.name}: ${JSON.stringify(reply.error ?? reply.result).slice(0, 2000)}`);
  }
  const facts = jobFacts(reply.result);
  const record: JobRecord = { ...base, runId, ref, submittedAt: new Date().toISOString(), ...(facts !== undefined && { facts }) };
  saveJob(config, record);
  return record;
}

/** Copy a finished job's run directory (minus molq's own files) to `target`. */
export function copyRun(job: JobRecord, target: string): boolean {
  const run = runDirectory(job);
  if (!existsSync(run)) return false;
  mkdirSync(target, { recursive: true });
  cpSync(run, target, { recursive: true, filter: (source) => !basename(source).startsWith(".molq-") });
  return true;
}

/**
 * Copy the named entries of a finished job's run directory to `target`, and
 * nothing else: a job may write what it likes there, a grade or a round record
 * included. Links are left out.
 */
export function copyOutputs(job: JobRecord, target: string, names: readonly string[]): boolean {
  const run = runDirectory(job);
  if (!existsSync(run)) return false;
  mkdirSync(target, { recursive: true });
  for (const name of names) {
    const source = join(run, name);
    if (existsSync(source)) cpSync(source, join(target, name), { recursive: true, filter: (path) => !lstatSync(path).isSymbolicLink() });
  }
  return true;
}

/** Queue a message for a session. `key` names what it tells: the same key again is the same notice, not a second one. */
export function addNotice(config: TaskforgeConfig, sessionId: string | undefined, task: string, text: string, key?: string): Notice | undefined {
  if (sessionId === undefined) return undefined;
  const id = key === undefined ? randomUUID() : createHash("sha256").update(`${sessionId}\0${task}\0${key}`).digest("hex").slice(0, 32);
  const path = join(noticesDir(config), `${id}.json`);
  const known = key === undefined ? undefined : readJson<Notice>(path);
  if (known !== undefined) return known;
  const notice: Notice = { id, sessionId, task, text, createdAt: new Date().toISOString() };
  writeJson(path, notice);
  return notice;
}

export function pendingNotices(config: TaskforgeConfig): Notice[] {
  return openRecords<Notice>(noticesDir(config), (notice) => notice.deliveredAt !== undefined).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function markDelivered(config: TaskforgeConfig, notice: Notice): void {
  writeJson(join(noticesDir(config), `${notice.id}.json`), { ...notice, deliveredAt: new Date().toISOString() });
}

/** Jobs of one task that have not reached a terminal state. */
export function openJobs(config: TaskforgeConfig, task: string): JobRecord[] {
  return unhandledJobs(config).filter((job) => job.task === task && job.facts?.terminal !== true);
}

/** Whether a message about this task is still to come: a job the watcher has not settled, or a notice the session has not taken. */
export function expectsNotice(config: TaskforgeConfig, task: string, sessionId: string | undefined): boolean {
  return unhandledJobs(config).some((job) => job.task === task) || pendingNotices(config).some((notice) => notice.sessionId === sessionId);
}

/** The jobs of one blind/oracle batch of a task. */
export function batchJobsOf(config: TaskforgeConfig, task: string, batch: string): JobRecord[] {
  return allJobs(config).filter((job) => job.task === task && job.round?.batch === batch);
}
