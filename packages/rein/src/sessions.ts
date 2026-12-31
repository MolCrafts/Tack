/**
 * Every task of the bot belongs to a DSH session, the parent of its readers:
 * its first attempt opens a session titled after the issue in the
 * repository's workspace, later attempts reuse it, and each attempt is a
 * background job of kind `rein` in that session. The Jobs control
 * lists it, its output is the reader's event stream, and the `tackTasks`
 * projection makes opening the session open the Rein tab.
 */
import { report, TEARDOWN } from "@tack/devkit";
import { readState, writeAtomic } from "@tack/lab";
import { attemptId, type AttemptRecord, type Task } from "./core/model.js";
import type { AttemptLog, Recorder } from "./lab.js";

export interface JobHandle {
  append(text: string): void;
  updateProgress(text: string): void;
}

export interface Jobs {
  start(spec: { kind: string; label: string; owner: string; run(handle: JobHandle): { cancel(reason?: string): void; done: Promise<{ status: "completed" | "killed" | "failed"; detail?: string; result?: string }> } }): string;
}

export interface SessionBinderDeps {
  /** `$stateDir/sessions.json`: task key → session id. */
  path: string;
  jobs: () => Jobs | undefined;
  /** Whether a session still opens (it may have been deleted). */
  exists: (sessionId: string) => Promise<boolean>;
  /** Open a new session for a task; undefined when this host cannot. */
  open: (task: Task) => Promise<string | undefined>;
  cancel: (key: string) => void;
  warn: (message: string) => void;
}

const OUTCOME: Record<NonNullable<AttemptRecord["outcome"]>, "completed" | "killed" | "failed"> = {
  done: "completed",
  failed: "failed",
  stalled: "failed",
  interrupted: "killed",
};

export class SessionBinder implements Recorder {
  /** The file's content, written through: this is its only writer, and the panel asks for every task's session. */
  private readonly sessions: Map<string, string>;
  /** Sessions being looked up or opened, by task key. */
  private readonly opening = new Map<string, Promise<string | undefined>>();

  constructor(private readonly deps: SessionBinderDeps) {
    const known = readState<Record<string, string>>(deps.path, deps.warn, (value) => typeof value === "object" && value !== null && !Array.isArray(value));
    this.sessions = new Map(Object.entries(known ?? {}));
  }

  /** The task's session, once it has one. */
  sessionOf(key: string): string | undefined {
    return this.sessions.get(key);
  }

  /** The same, opened again where it is gone: one session, however many ask at once. */
  ensure(task: Task): Promise<string | undefined> {
    const under = this.opening.get(task.key);
    if (under !== undefined) return under;
    const opening = this.look(task).finally(() => this.opening.delete(task.key));
    this.opening.set(task.key, opening);
    return opening;
  }

  private async look(task: Task): Promise<string | undefined> {
    const known = this.sessions.get(task.key);
    if (known !== undefined && (await this.deps.exists(known))) return known;
    const opened = await this.deps.open(task);
    if (opened !== undefined) {
      this.sessions.set(task.key, opened);
      writeAtomic(this.deps.path, `${JSON.stringify(Object.fromEntries(this.sessions), null, 2)}\n`);
    }
    return opened;
  }

  begin(task: Task, attempt: AttemptRecord): AttemptLog {
    const buffered: string[] = [];
    let handle: JobHandle | undefined;
    let finish: ((outcome: { status: "completed" | "killed" | "failed"; detail?: string; result?: string }) => void) | undefined;
    let final: { status: "completed" | "killed" | "failed"; detail?: string; result?: string } | undefined;
    const write = (text: string) => (handle !== undefined ? handle.append(text) : void buffered.push(text));
    void (async () => {
      const jobs = this.deps.jobs();
      if (jobs === undefined) return;
      const sessionId = await this.ensure(task);
      if (sessionId === undefined) return;
      report({ id: attemptId(task, attempt.n), kind: "agent", session: sessionId, rough: true });
      jobs.start({
        kind: "rein",
        label: `${task.repo}#${task.number} attempt ${attempt.n}`,
        owner: sessionId,
        run: (h) => {
          handle = h;
          for (const text of buffered.splice(0)) h.append(text);
          return {
            // Tack stopping is nobody who cancels: the task goes on at the next start.
            cancel: (reason) => {
              if (reason === undefined || !TEARDOWN.includes(reason)) this.deps.cancel(task.key);
            },
            done: new Promise((resolve) => {
              if (final !== undefined) resolve(final);
              else finish = resolve;
            }),
          };
        },
      });
    })().catch((error: unknown) => this.deps.warn(`${task.key}: cannot bind the attempt to a session: ${String(error)}`));
    return {
      step: (id, status, reason) => {
        write(`[${id}] ${status}${reason !== undefined ? `: ${reason}` : ""}\n`);
        handle?.updateProgress(`${id}: ${status}`);
      },
      log: (text) => write(`${text}\n`),
      end: (outcome, summary, error) => {
        final = { status: OUTCOME[outcome], detail: error ?? outcome, ...(summary !== undefined && { result: summary }) };
        write(`attempt ${attempt.n} ended: ${outcome}${error !== undefined ? ` (${error})` : ""}\n`);
        finish?.(final);
      },
    };
  }
}

/** Both recorders see every attempt. */
export function recorders(...all: (Recorder | undefined)[]): Recorder | undefined {
  const present = all.filter((r): r is Recorder => r !== undefined);
  if (present.length <= 1) return present[0];
  return {
    begin(task, attempt) {
      const logs = present.map((r) => r.begin(task, attempt)).filter((l): l is AttemptLog => l !== undefined);
      return {
        step: (id, status, reason) => logs.forEach((l) => l.step(id, status, reason)),
        log: (text) => logs.forEach((l) => l.log(text)),
        end: (outcome, summary, error) => logs.forEach((l) => l.end(outcome, summary, error)),
      };
    },
  };
}
