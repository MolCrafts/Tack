/**
 * The reader's side: which tasks run now, and one attempt from checkout to
 * answer. An attempt writes nothing to GitHub itself; it leaves effects.
 */
import type { AttemptLog, Recorder } from "../lab.js";
import { asksReview, promptFor, type Reading, type ReadSpec, renderReview, type Review, REVIEW_SCHEMA } from "../reading.js";
import { isTransient, type Tracker } from "../tracker/types.js";
import type { Workspaces } from "../workspace/workspaces.js";
import { ActivityTracker, type AgentEvent, errorText, FatalRunError, isFatalMessage } from "@tack/devkit";
import type { Board } from "./board.js";
import type { Checkouts } from "./checkouts.js";
import { failureBackoffMs, type AttemptRecord, type Task } from "./model.js";

/** Has Rein read for a task; rejects without an answer. */
export type Read = (task: Task, spec: ReadSpec) => Promise<Reading>;

export interface Live {
  abort: AbortController;
  attempt: number;
  startedAt: number;
  activity: ActivityTracker;
  events: { at: number; type: string; text?: string }[];
}

/** Transient failures (GitHub 5xx, network, a full model service) retried before they start counting as real ones. */
const MAX_TRANSIENT_RETRIES = 8;

/** The task ended (or was cancelled) while an attempt was at it. */
export class Cancelled extends Error {}

export interface AttemptDeps {
  board: Board;
  tracker: Tracker;
  workspaces: Workspaces;
  checkouts: Checkouts;
  read: Read;
  recorder?: Recorder;
}

export class Attempts {
  /** The attempts under way, by task key. */
  readonly live = new Map<string, Live>();
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: AttemptDeps) {}

  /** Interrupt every reader. */
  abortAll(reason: Error): void {
    for (const live of this.live.values()) live.abort.abort(reason);
  }

  /** Resolves when the attempts and checkout removals under way, and those that follow from them, are over. */
  async idle(): Promise<void> {
    const { removing } = this.deps.checkouts;
    while (this.running.size + removing.size > 0) await Promise.allSettled([...this.running, ...removing.values()]);
  }

  checkStalls(): void {
    const { board } = this.deps;
    const { stallTimeoutMs } = board.config;
    const now = board.now();
    for (const [key, live] of this.live) {
      const budget = live.activity.stalled(stallTimeoutMs, now);
      if (budget === undefined) continue;
      const silent = live.activity.silentMs(now);
      board.log("warn", `${key}: the reader was silent for ${Math.round(silent / 1000)} s; interrupting`);
      live.abort.abort(new Error(`stalled: the reader was silent for ${budget} ms`));
    }
  }

  async dispatch(): Promise<void> {
    const { board, checkouts } = this.deps;
    const slots = board.config.maxWorkers - this.live.size;
    if (slots <= 0 || board.stopped) return;
    const now = board.now();
    const due = board.all()
      .filter((t) => t.stage === "queued" && (t.nextRunAt ?? 0) <= now && !this.live.has(t.key) && !checkouts.removing.has(t.key))
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.createdAt - b.createdAt)
      .slice(0, slots);
    for (const candidate of due) {
      if (board.stopped) return;
      const claimed = await board.update(candidate.key, (task) => {
        if (task.stage !== "queued" || checkouts.removing.has(task.key)) return; // cancelled since it was picked
        task.stage = "running";
        task.attempts += 1;
        delete task.nextRunAt;
      });
      if (claimed === undefined || claimed.stage !== "running") continue;
      const live: Live = { abort: new AbortController(), attempt: claimed.attempts, startedAt: now, activity: new ActivityTracker(() => board.now()), events: [] };
      this.live.set(claimed.key, live);
      const running = this.attempt(claimed, live).finally(() => {
        this.live.delete(claimed.key);
        this.running.delete(running);
        checkouts.dropWorkspace(claimed.key);
      });
      this.running.add(running);
    }
  }

  private async attempt({ key, repo, number, attempts }: Task, live: Live): Promise<void> {
    const { board, tracker, workspaces, read } = this.deps;
    const { signal } = live.abort;
    const { effort } = board.config;
    const record: AttemptRecord = { n: attempts, startedAt: board.now() };
    let rec: AttemptLog | undefined;
    const onEvent = (event: AgentEvent): void => {
      live.activity.heard(event);
      const { type, text } = event;
      if (type === "alive") return;
      rec?.log(`${type}${text !== undefined ? `: ${text}` : ""}`);
      live.events.push({ at: live.activity.lastAt, type, ...(text !== undefined && { text }) });
      if (live.events.length > 50) live.events.shift();
    };
    try {
      signal.throwIfAborted();
      // What it is asked now; what arrives later waits for the next attempt.
      const task = await board.serial(async () => {
        const current = board.store.tasks.get(key);
        if (current === undefined || current.stage !== "running" || signal.aborted) return undefined;
        const copy = structuredClone(current);
        copy.history.push(record);
        copy.consumed = copy.pending;
        copy.pending = [];
        await board.save(copy);
        return copy;
      });
      if (task === undefined) throw new Cancelled("cancelled before start");
      rec = this.beginRecord(task, record);
      rec?.step("checkout", "running");
      const issue = await tracker.issue(repo, number);
      signal.throwIfAborted();
      if (issue === undefined || issue.state === "closed") throw new Cancelled(issue === undefined ? "issue no longer exists" : "issue closed");
      const asked = task.notes.filter((note) => task.consumed!.includes(note.triggerId));
      const mode = issue.isPr && asked.some(({ kind, body }) => kind === "pushed" || asksReview(body)) ? "review" : "answer";
      const base = issue.isPr ? issue.baseRef! : await tracker.defaultBranch(repo);
      const { path, head } = await workspaces.ensure({ repo, number, base, pull: issue.isPr, signal });
      await board.update(key, (t) => void Object.assign(t, { title: issue.title, url: issue.url, isPr: issue.isPr, workspace: path, mode }));
      const requests = asked.flatMap(({ actor, body }) => (body === undefined ? [] : [{ actor, body }]));
      const prompt = promptFor(mode, { repo, issue, base, requests, ...(issue.isPr && { diff: await workspaces.changeOf(path, base) }) });
      signal.throwIfAborted();
      rec?.step("checkout", "completed", `${head.slice(0, 7)} (base ${base})`);
      rec?.step("read", "running");
      const { answer, structured } = await read(task, {
        cwd: path,
        label: `${mode} ${key}`,
        prompt,
        ...(mode === "review" && { schema: REVIEW_SCHEMA }),
        effort,
        signal,
        onEvent,
      });
      signal.throwIfAborted();
      rec?.step("read", "completed");
      if (mode === "answer") await this.done(key, record, rec, answer);
      else {
        const review = structured as Review;
        const named = review.head_sha.toLowerCase();
        if (named.length < 7 || !head.startsWith(named)) throw new Error(`the reviewer names ${JSON.stringify(review.head_sha)} as the commit it read, not ${head}`);
        await this.done(key, record, rec, renderReview(review), head, review.summary);
      }
    } catch (error) {
      await this.failed(key, record, rec, error);
    }
  }

  /** Posted as a review of `head`, or without one as a comment; the task is done until asked again. */
  private async done(key: string, record: AttemptRecord, rec: AttemptLog | undefined, text: string, head?: string, summary = text): Promise<void> {
    const { board } = this.deps;
    Object.assign(record, { endedAt: board.now(), outcome: "done", summary });
    await board.serial(async () => {
      const task = board.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = closed(task, record);
      copy.failures = 0;
      delete copy.transientFailures;
      delete copy.lastError;
      copy.summary = summary;
      const body = `${text}\n\n<sub>${board.config.botLogin}${head !== undefined ? ` · reviewed ${head.slice(0, 7)}` : ""}</sub>`;
      if (head === undefined) await board.addEffect(key, "comment", { body });
      else {
        await board.addEffect(key, "review", { body, commitId: head });
        copy.reviewedSha = head;
      }
      copy.stage = "done";
      if (copy.pending.length > 0) {
        copy.stage = "queued";
        copy.nextRunAt = board.now();
      }
      await board.save(copy);
      board.log("info", `${key} attempt ${record.n}: done`);
    });
    this.endRecord(rec, record);
  }

  private async failed(key: string, record: AttemptRecord, rec: AttemptLog | undefined, error: unknown): Promise<void> {
    const { board } = this.deps;
    const { maxAttempts, maxRetryBackoffMs } = board.config;
    const message = errorText(error);
    const over = error instanceof Cancelled || board.stopped;
    Object.assign(record, { endedAt: board.now(), error: message, outcome: message.startsWith("stalled") ? "stalled" : over ? "interrupted" : "failed" });
    this.endRecord(rec, record);
    await board.serial(async () => {
      const task = board.store.tasks.get(key);
      if (task === undefined) return;
      const copy = closed(task, record);
      // Cancelled, closed or merged meanwhile: the stage already says why.
      if (copy.stage !== "running") {
        if (copy.history.some((h) => h.n === record.n && h.startedAt === record.startedAt)) await board.save(copy);
        return;
      }
      copy.pending = [...(task.consumed ?? []), ...copy.pending];
      if (over) {
        if (!board.stopped) {
          copy.stage = "cancelled"; // else it stays running, and is recovered on the next start
          await board.dropEffects(key, message);
        }
        return board.save(copy);
      }
      copy.lastError = message;
      const fatal = error instanceof FatalRunError || isFatalMessage(message);
      // A GitHub outage or a full model service says nothing about the task: back off, but do not spend an attempt on it.
      // Unrecoverable environment errors (auth, quota, disk full) block at once without spending retries.
      const transient = !fatal && isTransient(error) && (copy.transientFailures ?? 0) < MAX_TRANSIENT_RETRIES;
      const lost = transient ? (copy.transientFailures = (copy.transientFailures ?? 0) + 1) : (copy.failures += 1);
      if (fatal || (!transient && copy.failures >= maxAttempts)) {
        copy.stage = "blocked";
        // The reason stays in the panel: it may name files or addresses of this machine.
        await board.addEffect(key, "comment", {
          body: `I could not finish this${copy.failures > 1 ? ` after ${copy.failures} attempts` : ""}. Mention me again to retry.`,
        });
      } else {
        copy.stage = "queued";
        copy.nextRunAt = board.now() + failureBackoffMs(lost, maxRetryBackoffMs);
      }
      await board.save(copy);
      board.log(
        fatal ? "error" : "warn",
        `${key} attempt ${record.n} ${fatal ? "fatal error (blocked immediately)" : `failed (${copy.failures}/${maxAttempts})`}: ${message}`,
      );
    });
  }

  /** Start recording an attempt; a recorder failure is logged and never stops the work. */
  private beginRecord(task: Task, record: AttemptRecord): AttemptLog | undefined {
    try {
      return this.deps.recorder?.begin(task, record);
    } catch (error) {
      this.deps.board.log("warn", `${task.key}: cannot record the attempt: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private endRecord(rec: AttemptLog | undefined, { outcome, summary, error }: AttemptRecord): void {
    rec?.end(outcome!, summary, error);
  }
}

/** The task with this attempt's record as it ended, and nothing in a reader's hands. */
function closed(task: Task, record: AttemptRecord): Task {
  const copy = structuredClone(task);
  Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
  delete copy.consumed;
  return copy;
}
