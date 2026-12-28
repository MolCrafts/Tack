/**
 * A person's stop on a task (its batch item was cancelled, or its batch
 * stopped): `<task>/stopped.json`. Its jobs are cancelled where molq can; one
 * that ends all the same is still recorded, but the validation plan starts
 * nothing more. Taking the item up again removes the stop.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TaskforgeConfig } from "./config.js";
import { openJobs } from "./jobs.js";
import { jobCancel } from "./molq.js";
import { readJson, writeJson } from "./task.js";

export interface Stop { at: string; reason: string }

const stopPath = (task: string): string => join(task, "stopped.json");

export const stopOf = (task: string): Stop | undefined => readJson<Stop>(stopPath(task));

export const clearStop = (task: string): void => rmSync(stopPath(task), { force: true });

/** Refuse to start anything on a stopped task. */
export function refuseStopped(task: string): void {
  const stop = stopOf(task);
  if (stop !== undefined) throw new Error(`this task was stopped (${stop.reason}); it goes on once its batch item is taken up again: reply to the item, or run its batch`);
}

/** Stop a task and cancel its jobs. What could not be cancelled is returned; the task is stopped all the same. */
export async function stopTask(config: TaskforgeConfig, task: string, reason: string): Promise<{ cancelled: number; errors: string[] }> {
  if (!existsSync(task)) return { cancelled: 0, errors: [] }; // not begun
  writeJson(stopPath(task), { at: new Date().toISOString(), reason } satisfies Stop);
  const errors: string[] = [];
  let cancelled = 0;
  for (const job of openJobs(config, task)) {
    try {
      const reply = await jobCancel(config, job.ref);
      if (reply.ok) cancelled++;
      else errors.push(`${job.name} (${job.runId}): ${reply.error?.message ?? "not cancelled"}`);
    } catch (error) {
      errors.push(`${job.name} (${job.runId}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { cancelled, errors };
}
