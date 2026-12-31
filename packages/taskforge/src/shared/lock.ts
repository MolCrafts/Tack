/**
 * One writer at a time on a task's records, across processes: a tool of the
 * host and `tack taskforge` on the command line change the same journal by
 * reading and rewriting it. The lock is a file naming its holder. It is taken
 * over from a process that died, and from the empty file earlier versions left
 * there, which locked nothing. (The Plan lock of `@tack/lab` is private to it
 * and passes to the next writer after 30 seconds, holder or not.)
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FlowError } from "../flow/files.js";

const LOCK = "inputs/experience/.record.lock";
const WAIT_MS = 10_000;
/** Nothing holds it this long: the work inside takes well under a second. */
const ABANDONED_MS = 600_000;
/** A holder writes its name right after making the file. */
const UNNAMED_MS = 5_000;

interface Holder { pid: number; host: string; token: string }

/** The locks this process holds: work that takes one may call more work that does. */
const held = new Set<string>();

const pause = (ms: number): unknown => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const age = (path: string): number => Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
const content = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined; // released meanwhile
  }
};

function holderOf(text: string): Holder | undefined {
  try {
    return JSON.parse(text) as Holder;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function abandoned(lock: string, text: string): boolean {
  const holder = holderOf(text);
  if (holder === undefined) return age(lock) > UNNAMED_MS;
  return age(lock) > ABANDONED_MS || (holder.host === hostname() && !alive(holder.pid));
}

/** Remove an abandoned lock. One process at a time does, and only the lock it looked at: another may have taken it over by now. */
function clear(lock: string, seen: string): void {
  const claim = `${lock}.clearing`;
  try {
    mkdirSync(claim);
  } catch {
    if (age(claim) > ABANDONED_MS) rmdirSync(claim);
    return;
  }
  try {
    if (content(lock) === seen) rmSync(lock, { force: true });
  } finally {
    rmdirSync(claim);
  }
}

function take(lock: string, mine: string): boolean {
  try {
    writeFileSync(lock, mine, { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return false;
  }
}

/** Run `work` as the only writer of the task's records. */
export function withTaskLock<T>(task: string, work: () => T, waitMs = WAIT_MS): T {
  const lock = join(resolve(task), LOCK);
  if (held.has(lock)) return work();
  mkdirSync(dirname(lock), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), token: randomUUID() } satisfies Holder);
  const deadline = Date.now() + waitMs;
  while (!take(lock, mine)) {
    const text = content(lock);
    if (text !== undefined && abandoned(lock, text)) clear(lock, text);
    else if (Date.now() > deadline) throw new FlowError(`another process (${holderOf(text ?? "")?.pid ?? "unknown"}) is recording in this task; try again (${lock})`);
    pause(20);
  }
  held.add(lock);
  try {
    return work();
  } finally {
    held.delete(lock);
    if (existsSync(lock) && content(lock) === mine) rmSync(lock, { force: true });
  }
}
