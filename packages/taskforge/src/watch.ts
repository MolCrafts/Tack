/**
 * The watcher: one pass moves every unfinished job forward and delivers
 * pending notices to live sessions. It is idempotent and keeps all state on
 * disk, so a restarted host picks up where the last one stopped; a notice for
 * a session that is not open stays queued until it is.
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { basename, relative } from "node:path";
import type { TaskforgeConfig } from "./shared/config.js";
import { addNotice, allJobs, markDelivered, pendingNotices, runDirectory, saveJob, unhandledJobs, type JobRecord } from "./shared/jobs.js";
import { jobFacts, jobStatus } from "./shared/molq.js";
import { finishBatch, settleSolver, settleVerifier } from "./grade/index.js";

const PARALLEL = 4;

function computeNotice(group: JobRecord[]): string {
  const task = group[0]!.task;
  const lines = group.map((job) => {
    const facts = job.facts!;
    const where = job.copiedTo ?? runDirectory(job);
    return `- ${job.name} (${job.runId}): ${facts.state}${facts.exitCode !== null ? `, exit ${facts.exitCode}` : ""} — results in ${relative(task, where)} (stdout, stderr and everything the command wrote)`;
  });
  const ok = group.every((job) => job.facts?.state === "succeeded");
  return [
    `[question] Computation ${group.length > 1 ? `group ${group[0]!.group} (${group.length} shards)` : group[0]!.name} has ended${ok ? "" : " — not every job succeeded"}.`,
    ...lines,
    ok ? "Check the results themselves before relying on them." : "Read stderr before deciding what to do; a platform fault is not a scientific result.",
  ].join("\n");
}

async function refresh(config: TaskforgeConfig, job: JobRecord): Promise<void> {
  const reply = await jobStatus(config, job.ref);
  const facts = jobFacts(reply.result);
  if (facts === undefined) return;
  job.facts = facts;
  // A job held for a place gets its molq ref only when it is sent.
  const ref = reply.result?.ref as Record<string, unknown> | undefined;
  if (ref !== undefined) job.ref = ref;
  if (facts.terminal && job.settledAt === undefined) job.settledAt = new Date().toISOString();
  saveJob(config, job);
}

async function settle(config: TaskforgeConfig, job: JobRecord): Promise<void> {
  if (job.kind === "compute") {
    if (job.resultsDir !== undefined && job.copiedTo === undefined && existsSync(runDirectory(job))) {
      mkdirSync(job.resultsDir, { recursive: true });
      cpSync(runDirectory(job), job.resultsDir, { recursive: true, filter: (source) => !basename(source).startsWith(".molq-") });
      job.copiedTo = job.resultsDir;
    }
    job.handled = true;
    saveJob(config, job);
    const group = allJobs(config).filter((item) => item.group === job.group);
    if (group.every((item) => item.handled === true)) addNotice(config, job.sessionId, job.task, computeNotice(group));
    return;
  }
  if (job.kind === "solver") await settleSolver(config, job);
  else settleVerifier(job);
  job.handled = true;
  saveJob(config, job);
  finishBatch(config, job);
}

export interface WatchPass {
  refreshed: number;
  settled: number;
  delivered: number;
  errors: string[];
}

type Notify = (sessionId: string, text: string) => boolean;

/** The last pass over each state directory. */
const passes = new Map<string, Promise<unknown>>();

/**
 * One pass. `notify` queues a message to a live session and says whether it
 * could. Passes over one state directory run one after the other: two at once
 * would both settle the same solver job and grade its round twice.
 */
export function watchOnce(config: TaskforgeConfig, notify: Notify): Promise<WatchPass> {
  const pass = (passes.get(config.stateDir) ?? Promise.resolve()).then(() => onePass(config, notify));
  passes.set(config.stateDir, pass.catch(() => undefined));
  return pass;
}

async function onePass(config: TaskforgeConfig, notify: Notify): Promise<WatchPass> {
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
          pass.errors.push(`${job.runId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }),
    );
  }
  for (const job of open.filter((item) => item.facts?.terminal === true)) {
    try {
      await settle(config, job);
      pass.settled++;
    } catch (error) {
      pass.errors.push(`${job.runId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const notice of pendingNotices(config)) {
    if (notify(notice.sessionId, notice.text)) {
      markDelivered(config, notice);
      pass.delivered++;
    }
  }
  return pass;
}

/** Run a pass every `watchSeconds` until stopped; the configuration is asked for at each one, and undefined skips it. */
export function startWatcher(config: () => TaskforgeConfig | undefined, notify: Notify, onError: (message: string) => void = () => {}): () => void {
  let stopped = false;
  let seconds = 30;
  let timer: NodeJS.Timeout | undefined;
  const loop = async () => {
    if (stopped) return;
    try {
      const current = config();
      if (current !== undefined) {
        seconds = current.watchSeconds;
        for (const error of (await watchOnce(current, notify)).errors) onError(error);
      }
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
    if (!stopped) timer = setTimeout(() => void loop(), seconds * 1000);
  };
  timer = setTimeout(() => void loop(), 1000);
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

