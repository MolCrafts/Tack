/**
 * The watcher: one pass moves every unfinished job forward and delivers
 * pending notices to live sessions. It is idempotent and keeps all state on
 * disk, so a restarted host picks up where the last one stopped; a notice for
 * a session that is not open stays queued until it is.
 */
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import { configuredPlan } from "./flow/validation.js";
import type { TaskforgeConfig } from "./shared/config.js";
import { addNotice, allJobs, copyRun, markDelivered, pendingNotices, runDirectory, saveJob, unhandledJobs, type JobRecord, type Notice } from "./shared/jobs.js";
import { jobFacts, jobStatus, MISSING } from "./shared/molq.js";
import { readJson } from "./shared/task.js";
import { boundRound, writeRound, type Headless } from "./solve/index.js";
import { advanceValidation, resumeValidation, ValidationBusy } from "./solve/pipeline.js";
import { finishBatch, settleSolver, settleVerifier } from "./grade/index.js";

/** An error that comes back at this many passes is final: the job is closed with it. */
export const SETTLE_ATTEMPTS = 10;
/** The ledger must miss a job this many passes in a row before it counts as lost. */
const MISSED_PASSES = 3;
const PARALLEL = 4;

function computeNotice(group: JobRecord[]): string {
  const task = group[0]!.task;
  const lines = group.map((job) => {
    const facts = job.facts!;
    const where = job.copiedTo ?? runDirectory(job);
    return `- ${job.name} (${job.runId}): ${facts.state}${facts.exitCode !== null ? `, exit ${facts.exitCode}` : ""} — results in ${relative(task, where)} (stdout, stderr and everything the command wrote)`;
  });
  const ok = group.every((job) => job.facts?.state === "succeeded");
  const why = group.flatMap((job) => (job.facts?.error === undefined ? [] : [`- ${job.name} (${job.runId}): ${job.facts.error}`]));
  return [
    `[question] Computation ${group.length > 1 ? `group ${group[0]!.group} (${group.length} shards)` : group[0]!.name} has ended${ok ? "" : " — not every job succeeded"}.`,
    ...lines,
    ...why,
    ok ? "Check the results themselves before relying on them." : "Read stderr before deciding what to do; a platform fault is not a scientific result.",
  ].join("\n");
}

async function refresh(config: TaskforgeConfig, job: JobRecord): Promise<void> {
  const reply = await jobStatus(config, job.ref);
  const facts = jobFacts(reply.result) ?? missedFacts(job, reply.error?.kind === MISSING);
  if (facts !== undefined) {
    job.facts = facts;
    if (reply.ok) delete job.missedPasses;
    // The ref is molq's own only once molq has the job; until then it is the ledger's id.
    const ref = reply.result?.ref as Record<string, unknown> | undefined;
    if (ref !== undefined) job.ref = ref;
    if (facts.terminal && job.settledAt === undefined) job.settledAt = new Date().toISOString();
  } else if (job.missedPasses === undefined) return;
  saveJob(config, job);
}

/** A job that is gone from the ledger has nobody left to say how it ended: after a few passes it is lost. */
function missedFacts(job: JobRecord, missing: boolean): JobRecord["facts"] {
  if (!missing) return undefined;
  job.missedPasses = (job.missedPasses ?? 0) + 1;
  return job.missedPasses < MISSED_PASSES ? undefined : { state: "lost", terminal: true, exitCode: null, error: "the compute ledger no longer has this job" };
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The last write of a job: nothing asks for it again. */
function handled(config: TaskforgeConfig, job: JobRecord): void {
  job.handled = true;
  saveJob(config, job);
}

/** A computation ended: copy its results, and tell the session once its whole group has. */
function settleComputation(config: TaskforgeConfig, job: JobRecord): void {
  if (job.resultsDir !== undefined && job.copiedTo === undefined && copyRun(job, job.resultsDir)) {
    job.copiedTo = job.resultsDir;
    saveJob(config, job);
  }
  const group = job.group === undefined ? [job] : allJobs(config).filter((item) => item.group === job.group).map((item) => (item.runId === job.runId ? job : item));
  if (group.every((item) => item === job || item.handled === true)) addNotice(config, job.sessionId, job.task, computeNotice(group), `compute:${job.group ?? job.runId}`);
  handled(config, job);
}

/** Whether the task's rounds follow a validation plan. Read from its configuration: the job's own round may be archived by now. */
function isPlanned(task: string): boolean {
  const config = readJson<Record<string, unknown>>(join(task, "inputs", "question-config.json"));
  return config !== undefined && configuredPlan(config) !== undefined;
}

/** What a settled round leads to: the plan's next step, or the verdict of its batch. */
async function advance(config: TaskforgeConfig, job: JobRecord, headless: Headless): Promise<void> {
  const round = boundRound(job);
  if (!isPlanned(job.task)) {
    if (round !== undefined) finishBatch(config, job);
    return;
  }
  if (round?.status === "grading") return; // its verifier's own job goes on from there
  try {
    if (round === undefined) await resumeValidation(config, job.task, headless, job.sessionId, job.round!.batch);
    else await advanceValidation(config, job.task, round.version, headless, job.sessionId, round.batch);
  } catch (error) {
    if (error instanceof ValidationBusy) throw error;
    addNotice(config, job.sessionId, job.task, `[taskforge] Validation paused. Inspect status before resuming. ${messageOf(error)}`, `paused:${job.runId}`);
  }
}

async function settle(config: TaskforgeConfig, job: JobRecord, headless: Headless): Promise<void> {
  if (job.kind === "compute") return settleComputation(config, job);
  const { dir, id } = job.round!;
  const round = boundRound(job);
  if (job.kind === "solver") {
    // A round.json that is missing altogether is written again; one that names another round is not this job's.
    const lost = round === undefined && id === undefined && existsSync(dir) && !existsSync(join(dir, "round.json"));
    if (lost || round?.status === "running") await settleSolver(config, job);
  } else if (round?.status === "grading" && round.verifier_run === job.runId) settleVerifier(job);
  await advance(config, job, headless);
  handled(config, job);
}

/** Settling failed at every pass: close the round with the error, go on from there, and say so once. */
async function giveUp(config: TaskforgeConfig, job: JobRecord, error: unknown, headless: Headless): Promise<void> {
  const reason = `could not be settled after ${SETTLE_ATTEMPTS} attempts: ${messageOf(error)}`;
  const round = job.round === undefined ? undefined : boundRound(job);
  const open = round !== undefined && (job.kind === "solver" ? round.status === "running" : round.status === "grading" && round.verifier_run === job.runId);
  // With its verifier refused the submission is there, and only the grade is missing.
  const status = job.kind === "verifier" || job.verifierRefused !== undefined ? "grading_failed" : "platform_failure";
  if (open) writeRound(job.round!.dir, { ...round, status, reason: `the ${job.kind} job ${reason}` });
  try {
    if (!open) throw error;
    await advance(config, job, headless);
  } catch (failure) {
    if (failure instanceof ValidationBusy) throw failure;
    addNotice(config, job.sessionId, job.task, `[taskforge] The ${job.kind} job ${job.name} (${job.runId}) ${reason}. Its files are in ${runDirectory(job)}.`, `unsettled:${job.runId}`);
  }
  handled(config, job);
}

/** Settle one job. Undefined when it is done, or must wait for a call that is moving its plan now; else what went wrong this time. */
async function trySettle(config: TaskforgeConfig, job: JobRecord, headless: Headless): Promise<string | undefined> {
  try {
    if ((job.settleAttempts ?? 0) >= SETTLE_ATTEMPTS) await giveUp(config, job, new Error("the last attempts failed"), headless);
    else await settle(config, job, headless);
    return undefined;
  } catch (error) {
    if (error instanceof ValidationBusy) return undefined;
    job.settleAttempts = (job.settleAttempts ?? 0) + 1;
    saveJob(config, job);
    if (job.settleAttempts >= SETTLE_ATTEMPTS) await giveUp(config, job, error, headless);
    return messageOf(error);
  }
}

export interface WatchPass {
  refreshed: number;
  settled: number;
  delivered: number;
  errors: string[];
}

/** Hand a message to a session. True (at once, or later) once the session took it; false leaves the notice for the next pass. */
export type Notify = (sessionId: string, text: string) => boolean | Promise<boolean>;

/** Notices on their way to a session whose answer is still open. */
const sending = new Set<string>();

function offer(config: TaskforgeConfig, notice: Notice, notify: Notify): boolean {
  const key = `${config.stateDir}\0${notice.id}`;
  if (sending.has(key)) return false;
  const taken = notify(notice.sessionId, notice.text);
  if (typeof taken === "boolean") {
    if (taken) markDelivered(config, notice);
    return taken;
  }
  sending.add(key);
  taken
    .then((yes) => { if (yes) markDelivered(config, notice); })
    .catch((error: unknown) => process.emitWarning(`taskforge: a notice for ${notice.sessionId} will be sent again: ${messageOf(error)}`))
    .finally(() => sending.delete(key));
  return false;
}

/** The last pass over each state directory. */
const passes = new Map<string, Promise<unknown>>();

/**
 * One pass. `headless` describes the solver CLI of the next round a validation
 * plan starts. `notify` hands a message to a live session and says whether it
 * took it. Passes over one state directory run one after the other: two at once
 * would both settle the same solver job and grade its round twice.
 */
export function watchOnce(config: TaskforgeConfig, notify: Notify, headless: Headless): Promise<WatchPass> {
  const pass = (passes.get(config.stateDir) ?? Promise.resolve()).then(() => onePass(config, notify, headless));
  passes.set(config.stateDir, pass.catch(() => undefined));
  return pass;
}

async function onePass(config: TaskforgeConfig, notify: Notify, headless: Headless): Promise<WatchPass> {
  const pass: WatchPass = { refreshed: 0, settled: 0, delivered: 0, errors: [] };
  const open = unhandledJobs(config);
  const pending = open.filter((job) => job.facts?.terminal !== true);
  for (let index = 0; index < pending.length; index += PARALLEL) {
    await Promise.all(
      pending.slice(index, index + PARALLEL).map(async (job) => {
        try {
          await refresh(config, job);
          pass.refreshed++;
        } catch (error) {
          pass.errors.push(`${job.runId}: ${messageOf(error)}`);
        }
      }),
    );
  }
  for (const job of open.filter((item) => item.facts?.terminal === true)) {
    try {
      const error = await trySettle(config, job, headless);
      if (error !== undefined) pass.errors.push(`${job.runId}: ${error}`);
      else if (job.handled) pass.settled++;
    } catch (error) {
      pass.errors.push(`${job.runId}: ${messageOf(error)}`);
    }
  }
  for (const notice of pendingNotices(config)) if (offer(config, notice, notify)) pass.delivered++;
  return pass;
}

/** Run a pass every `watchSeconds` until stopped; the configuration is asked for at each one, and undefined skips it. */
export function startWatcher(config: () => TaskforgeConfig | undefined, notify: Notify, headless: Headless, onError: (message: string) => void = () => {}): () => void {
  let stopped = false;
  let seconds = 30;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    if (stopped) return;
    try {
      const current = config();
      if (current !== undefined) {
        seconds = current.watchSeconds;
        for (const error of (await watchOnce(current, notify, headless)).errors) onError(error);
      }
    } catch (error) {
      onError(messageOf(error));
    }
    if (!stopped) timer = setTimeout(() => void loop(), seconds * 1000);
  };
  timer = setTimeout(() => void loop(), 1000);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

