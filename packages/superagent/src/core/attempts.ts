/**
 * The worker's side: which tasks run now, and one attempt from checkout to
 * outcome. An attempt writes nothing to GitHub itself; it leaves effects.
 */
import type { SuperagentConfig } from "../config.js";
import type { AttemptLog, Recorder } from "../lab.js";
import { isTransient, type Tracker } from "../tracker/types.js";
import type { Access, WorkerDriver, WorkerEvent, WorkerSession } from "../worker/types.js";
import { parseResult, parseWorkflow, renderPrompt, REPLY_TEMPLATE, REVIEW_TEMPLATE, stripResult, type WorkerResult } from "../workflow.js";
import { runHook, slug, type Workspaces } from "../workspace/workspaces.js";
import { commandOf, JUDICIOUS_ROOT, judiciousGuidance, report } from "@tack/devkit";
import type { Board } from "./board.js";
import type { Checkouts } from "./checkouts.js";
import { ciForPrompt, type CiPromptEntry } from "./ci.js";
import type { Intake } from "./intake.js";
import type { Merges } from "./merges.js";
import { attemptId, failureBackoffMs, namedDriver, type AttemptRecord, type Driver, type Task, type TaskOrigin, type TriggerKind } from "./model.js";

export interface Live {
  abort: AbortController;
  attempt: number;
  driver: Driver;
  startedAt: number;
  lastEventAt: number;
  events: { at: number; type: string; text?: string }[];
}

/** Transient failures (GitHub 5xx, network) retried before they start counting as real ones. */
const MAX_TRANSIENT_RETRIES = 8;

/** Which Judicious skills each kind of attempt calls for (replies answer, they do not write code). */
const JUDICIOUS_USE: Record<Exclude<AttemptMode, "reply">, string> = {
  work: "Use reuse before you add a function, module, option or dependency. Before you report ready, run polish on your change and fix what it finds; reach for distill, consolidate or harden when the request is that kind of work.",
  review: "Review through critique and polish as well as for correctness: duplicated or misplaced code, a wrapper or option with no reason to exist, a swallowed error or a broken invariant is a finding like any other. Report what they find; their editing steps do not apply here, since you change no files.",
};

const ACCESS: Record<SuperagentConfig["codexSandbox"], Access> = { "read-only": "read-only", "workspace-write": "workspace-write", "danger-full-access": "full" };

/** How one attempt works: `work` changes code, the other two only read (see ./engine.ts). */
export type AttemptMode = "work" | "reply" | "review";

/** The way an attempt works, from the triggers it answers (or, with none, from what the task was started for). */
export function attemptMode(kinds: readonly TriggerKind[], origin: TaskOrigin | undefined): AttemptMode {
  if (kinds.length === 0) return origin === "reply" || origin === "review" ? origin : "work";
  if (kinds.every((k) => k === "pushed")) return "review";
  if (kinds.every((k) => k === "opened")) return "reply";
  return "work";
}

/** The worker a person asked for. Tasks stored before `driverChoice` have it in the notes whose sender was checked then too. */
function chosenDriver(task: Task): Driver | undefined {
  return task.driverChoice ?? task.notes.filter((n) => n.kind === "mention" || n.kind === "enqueue").map((n) => namedDriver(n.body)).findLast((d) => d !== undefined);
}

/** The task ended (or was cancelled) while an attempt was at it. */
export class Cancelled extends Error {}

export interface AttemptDeps {
  board: Board;
  tracker: Tracker;
  workspaces: Workspaces;
  checkouts: Checkouts;
  intake: Intake;
  merges: Merges;
  drivers: Partial<Record<Driver, WorkerDriver>>;
  recorder?: Recorder;
}

export class Attempts {
  /** The attempts under way, by task key. */
  readonly live = new Map<string, Live>();
  private readonly running = new Set<Promise<void>>();
  /** The live attempt's record, by task key. */
  private readonly records = new Map<string, AttemptLog>();
  private readonly board: Board;
  private readonly tracker: Tracker;
  private readonly workspaces: Workspaces;
  private readonly checkouts: Checkouts;
  private readonly intake: Intake;
  private readonly merges: Merges;
  private readonly drivers: Partial<Record<Driver, WorkerDriver>>;
  private readonly recorder: Recorder | undefined;

  constructor(deps: AttemptDeps) {
    this.board = deps.board;
    this.tracker = deps.tracker;
    this.workspaces = deps.workspaces;
    this.checkouts = deps.checkouts;
    this.intake = deps.intake;
    this.merges = deps.merges;
    this.drivers = deps.drivers;
    this.recorder = deps.recorder;
  }

  /** Interrupt every worker. */
  abortAll(reason: Error): void {
    for (const live of this.live.values()) live.abort.abort(reason);
  }

  /** Resolves when the attempts and checkout removals under way, and those that follow from them, are over. */
  async idle(): Promise<void> {
    const { removing } = this.checkouts;
    while (this.running.size + removing.size > 0) await Promise.allSettled([...this.running, ...removing.values()]);
  }

  checkStalls(): void {
    const now = this.board.now();
    for (const [key, live] of this.live) {
      if (now - live.lastEventAt > this.board.config.stallTimeoutMs) {
        this.board.log("warn", `${key}: no worker activity for ${Math.round((now - live.lastEventAt) / 1000)} s; interrupting`);
        live.abort.abort(new Error(`stalled: no worker activity for ${this.board.config.stallTimeoutMs} ms`));
      }
    }
  }

  async dispatch(): Promise<void> {
    const slots = this.board.config.maxWorkers - this.live.size;
    if (slots <= 0 || this.board.stopped) return;
    const now = this.board.now();
    const due = this.board.all()
      .filter((t) => t.stage === "queued" && (t.nextRunAt ?? 0) <= now && !this.live.has(t.key) && !this.checkouts.removing.has(t.key))
      .sort((a, b) => (a.nextRunAt ?? 0) - (b.nextRunAt ?? 0) || a.createdAt - b.createdAt)
      .slice(0, slots);
    for (const candidate of due) {
      if (this.board.stopped) return;
      const claimed = await this.board.update(candidate.key, (task) => {
        if (task.stage !== "queued" || this.checkouts.removing.has(task.key)) return; // cancelled since it was picked
        task.stage = "running";
        task.attempts += 1;
        delete task.nextRunAt;
      });
      if (claimed === undefined || claimed.stage !== "running") continue;
      const live: Live = { abort: new AbortController(), attempt: claimed.attempts, driver: claimed.driver, startedAt: now, lastEventAt: now, events: [] };
      this.live.set(claimed.key, live);
      const running = this.attempt(claimed, live).finally(() => {
        this.live.delete(claimed.key);
        this.running.delete(running);
        this.checkouts.dropWorkspace(claimed.key);
      });
      this.running.add(running);
    }
  }

  private async attempt(task: Task, live: Live): Promise<void> {
    const record: AttemptRecord = { n: task.attempts, driver: task.driver, startedAt: this.board.now(), turns: 0 };
    const consumed: string[] = [];
    let session: WorkerSession | undefined;
    let rec: AttemptLog | undefined;
    const agent = attemptId(task, record.n);
    let calls = 0;
    const onEvent = (event: WorkerEvent): void => {
      live.lastEventAt = this.board.now();
      // Told when it is over, and not how it went.
      if (event.type === "command" || event.type === "file") report({ id: `${agent}/${++calls}`, agent, ...(event.type === "command" ? commandOf(event.text ?? "") : { kind: "file", name: "edit" }), outcome: "ok", ms: 0 });
      if (event.type === "usage" || event.type === "turn") return;
      rec?.log(`${event.type}${event.text !== undefined ? `: ${event.text.slice(0, 500)}` : ""}`);
      live.events.push({ at: live.lastEventAt, type: event.type, ...(event.text !== undefined && { text: event.text }) });
      if (live.events.length > 50) live.events.shift();
    };
    const signal = live.abort.signal;
    const checkAbort = (): void => {
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason));
    };
    const said = { id: agent, kind: "agent", name: task.key, plugin: "superagent", step: "Work" } as const;
    try {
      report(said);
      await this.board.update(task.key, (t) => void t.history.push(record));
      rec = this.beginRecord(task, record);
      rec?.step("checkout", "running");
      const issue = await this.tracker.issue(task.repo, task.number);
      checkAbort();
      if (issue === undefined || issue.state === "closed") throw new Cancelled(issue === undefined ? "issue no longer exists" : "issue closed");
      const mode = attemptMode(task.pending.flatMap((id) => task.notes.find((n) => n.triggerId === id)?.kind ?? []), task.origin);
      const readOnly = mode !== "work";
      let branch: string;
      let base: string;
      if (mode === "review") {
        if (!issue.isPr) throw new Cancelled("only a pull request can be reviewed");
        // The pull request's head, wherever it lives (a fork too), on a local branch that is never pushed.
        branch = `${this.board.config.branchPrefix}-review/${issue.number}`;
        base = issue.baseRef!;
      } else if (mode === "reply") {
        base = await this.tracker.defaultBranch(task.repo);
        branch = base;
      } else if (issue.isPr) {
        if (issue.headPushable === false) return await this.endBlocked(task.key, record, "This pull request's branch lives in a fork I cannot push to. Please open an issue or a branch in this repository instead.");
        branch = issue.headRef!;
        base = issue.baseRef!;
      } else {
        base = task.base ?? (await this.tracker.defaultBranch(task.repo));
        branch = task.branch ?? `${this.board.config.branchPrefix}/${task.number}-${slug(issue.title)}`;
      }
      const env = this.checkouts.hookEnv({ ...task, branch });
      const { path, created } = await this.workspaces.ensure({ repo: task.repo, number: task.number, branch, base, signal, ...(mode === "review" && { pull: issue.number }) });
      checkAbort();
      rec?.step("checkout", "completed", `${branch} (base ${base})`);
      // Read-only work runs no hooks, takes no worker settings and uses the built-in prompt.
      const workflow = readOnly ? parseWorkflow(undefined) : await this.checkouts.policy(task.repo, base);
      if (created && workflow.hooks.after_create) {
        try {
          await runHook("after_create", workflow.hooks.after_create, path, workflow.hooks.timeout_ms, env, true, signal);
        } catch (error) {
          await this.workspaces.remove({ repo: task.repo, number: task.number, hooks: undefined, env });
          throw error;
        }
      }
      const driverName = chosenDriver(task) ?? workflow.driver ?? this.board.config.defaultDriver;
      record.driver = driverName;
      live.driver = driverName;
      const driver = this.drivers[driverName];
      if (driver === undefined) throw new Error(`worker driver ${driverName} is not available on this host`);

      const fresh = await this.board.update(task.key, (t) => {
        t.title = issue.title;
        t.url = issue.url;
        t.isPr = issue.isPr;
        if (!readOnly) {
          t.branch = branch;
          t.base = base;
        }
        t.workspace = path;
        t.driver = driverName;
        if (issue.isPr) t.prNumber = issue.number;
        consumed.push(...t.pending);
        t.consumed = [...t.pending];
        t.pending = [];
      });
      if (fresh === undefined) throw new Cancelled("task removed");
      if (workflow.hooks.before_run) await runHook("before_run", workflow.hooks.before_run, path, workflow.hooks.timeout_ms, env, true, signal);
      checkAbort();

      const requestsOf = (ids: readonly string[]): { kind: string; actor: string; body: string }[] =>
        ids.flatMap((id) => {
          const note = fresh.notes.find((n) => n.triggerId === id) ?? this.board.store.tasks.get(task.key)?.notes.find((n) => n.triggerId === id);
          return note === undefined ? [] : [{ kind: note.kind, actor: note.actor, body: note.body ?? describeKind(note.kind, issue.isPr) }];
        });
      const { entries: ci, sha: ciSha } = readOnly ? { entries: [], sha: "" } : await this.ciContext(fresh, path);
      checkAbort();
      const template = mode === "review" ? REVIEW_TEMPLATE : mode === "reply" ? REPLY_TEMPLATE : workflow.template;
      const prompt = renderPrompt(template, {
        bot: this.board.config.botLogin,
        repo: task.repo,
        branch,
        base,
        attempt: record.n,
        note: fresh.recoveryNote ?? (fresh.lastError !== undefined && fresh.failures > 0 ? `The previous attempt failed: ${fresh.lastError}` : ""),
        issue: { number: issue.number, title: issue.title, body: issue.body, url: issue.url, is_pr: issue.isPr, labels: issue.labels, author: issue.author, comments: issue.comments.slice(-15) },
        requests: requestsOf(consumed),
        ci,
        ci_sha: ciSha,
        ...(mode === "review" && { diff_path: await this.workspaces.changeOf(path, base) }),
      }) + (mode === "reply" ? "" : `\n\n${judiciousGuidance(JUDICIOUS_USE[mode])}`);

      rec?.step("worker", "running", driverName);
      // A review starts fresh every time: a session that already reviewed an earlier head repeats itself instead of reading the new one.
      const resume = mode !== "review" && fresh.session?.driver === driverName ? fresh.session.ref : undefined;
      session = await driver.open({
        cwd: path,
        // Claude Code has no sandbox here: work on it, which someone chose, is asked for as what it is.
        access: readOnly ? "read-only" : driverName === "claude" ? "full" : ACCESS[workflow.codex.sandbox ?? this.board.config.codexSandbox],
        ...(mode === "review" && { readDirs: [JUDICIOUS_ROOT] }),
        ...(resume !== undefined && { resume }),
        ...((driverName === "claude" ? workflow.claude.model : workflow.model) !== undefined && { model: (driverName === "claude" ? workflow.claude.model : workflow.model)! }),
        env: { SUPERAGENT_TASK: task.key, SUPERAGENT_REPO: task.repo, SUPERAGENT_NUMBER: String(task.number) },
        signal,
        onEvent,
        codex: { networkAccess: workflow.codex.networkAccess, ...(workflow.codex.config !== undefined && { config: workflow.codex.config }) },
      });
      const opened = session;
      await this.board.update(task.key, (t) => {
        t.session = { driver: driverName, ref: opened.ref };
        delete t.recoveryNote;
      });

      const maxTurns = workflow.maxTurns ?? this.board.config.maxTurns;
      let text = prompt;
      let result: WorkerResult | undefined;
      let answer = "";
      for (let turn = 1; turn <= maxTurns; turn++) {
        record.turns = turn;
        const outcome = await session.turn(text);
        rec?.log(`turn ${turn}: ${outcome.status}${outcome.error !== undefined ? ` (${outcome.error})` : ""}`);
        if (session.ref !== "" && session.ref !== opened.ref) await this.board.update(task.key, (t) => void (t.session = { driver: driverName, ref: session!.ref }));
        checkAbort();
        if (outcome.status !== "completed") throw new Error(outcome.error ?? `turn ${outcome.status}`);
        answer = outcome.answer ?? "";
        result = parseResult(answer);
        // New requests that arrived during the turn continue on the same session (Symphony continuation).
        // A read-only worker could not do them, and after the last turn nobody would: they stay pending for the next attempt.
        const late = readOnly || turn === maxTurns ? [] : await this.takePending(task.key);
        if (late.length > 0) {
          consumed.push(...late);
          const lines = requestsOf(late).map((r) => `- [${r.kind}] @${r.actor}: ${r.body}`).join("\n");
          text = `New requests arrived while you were working:\n${lines}\n\nHandle them too, then end with the result block again.`;
          result = undefined;
          continue;
        }
        if (result !== undefined) break;
        text = "Continue the task. When it is done (or you need a person), end your final message with the <tack-result>{…}</tack-result> block described earlier.";
      }
      if (workflow.hooks.after_run) await runHook("after_run", workflow.hooks.after_run, path, workflow.hooks.timeout_ms, env, false, signal).catch(() => undefined);
      if (result === undefined) throw new Error(`no result block after ${maxTurns} turns`);
      rec?.step("worker", "completed", `${record.turns} turn(s)`);
      if (readOnly) await this.finishReadOnly(task.key, record, result, answer, mode, issue.headSha);
      else await this.finishAttempt(task.key, record, result, answer, path);
    } catch (error) {
      await this.failAttempt(task.key, record, consumed, error);
    } finally {
      await session?.close().catch(() => undefined);
      report({ ...said, outcome: signal.aborted ? "cancelled" : record.outcome === undefined || record.outcome === "failed" ? "failed" : "ok" });
    }
  }

  private async takePending(key: string): Promise<string[]> {
    let taken: string[] = [];
    await this.board.update(key, (t) => {
      taken = t.pending;
      t.consumed = [...(t.consumed ?? []), ...taken];
      t.pending = [];
    });
    return taken;
  }

  private async finishAttempt(key: string, record: AttemptRecord, result: WorkerResult, answer: string, path: string): Promise<void> {
    record.endedAt = this.board.now();
    record.outcome = result.status;
    record.summary = result.summary;
    const current = this.board.store.tasks.get(key);
    if (current === undefined) return;
    let pushed = false;
    if (result.status === "ready") {
      const remoteRef = (await this.workspaces.hasBranch(current.repo, current.branch!)) ? `origin/${current.branch}` : `origin/${current.base}`;
      const head = await this.workspaces.settle(current.repo, path, result.title ?? `${current.isPr ? "Address review" : "Resolve"} #${current.number}`);
      pushed = head !== current.pushedSha && (await this.workspaces.ahead(path, remoteRef)) > 0;
    }
    await this.board.serial(async () => {
      const task = this.board.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      copy.failures = 0;
      delete copy.consumed;
      delete copy.transientFailures;
      delete copy.lastError;
      copy.summary = result.summary;
      const footer = `\n\n<sub>${this.board.config.botLogin} · ${record.driver} · attempt ${record.n}</sub>`;
      if (result.status === "ready" && pushed) {
        await this.board.addEffect(key, "push", {});
        const opensPr = !copy.isPr && copy.prNumber === undefined;
        if (opensPr) {
          const title = result.title ?? (copy.title !== "" ? copy.title : `Resolve #${copy.number}`);
          await this.board.addEffect(key, "pull_request", { title, body: `${result.summary}\n\nCloses #${copy.number}` });
        }
        const where = copy.isPr ? "Pushed to this pull request." : opensPr ? "Pull request: {{pr}}" : "Pushed to {{pr}}.";
        await this.board.addEffect(key, "comment", { body: `${result.summary}\n\n${where}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "ci";
      } else if (result.status === "ready") {
        await this.board.addEffect(key, "comment", { body: `${stripResult(answer) || result.summary}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "human";
      } else if (result.status === "waiting") {
        await this.board.addEffect(key, "comment", { body: `${stripResult(answer) || result.summary}${footer}` });
        copy.stage = "waiting";
        copy.waitingOn = "human";
      } else {
        await this.board.addEffect(key, "comment", { body: `I am blocked: ${result.summary}${footer}` });
        copy.stage = "blocked";
      }
      if (copy.pending.length > 0 && copy.stage !== "blocked") {
        copy.stage = "queued";
        delete copy.waitingOn;
        copy.nextRunAt = this.board.now();
      }
      await this.board.save(copy);
      this.board.log("info", `${key} attempt ${record.n}: ${result.status}${pushed ? " (push queued)" : ""}`);
    });
    this.records.get(key)?.step("result", "completed", `${result.status}${pushed ? ", push queued" : ""}`);
    this.endRecord(key, result.status, result.summary);
  }

  /** A reply is posted as a comment, a review as a pull request review; either way the task is done until asked again. */
  private async finishReadOnly(key: string, record: AttemptRecord, result: WorkerResult, answer: string, mode: AttemptMode, headSha: string | undefined): Promise<void> {
    record.endedAt = this.board.now();
    record.outcome = result.status;
    record.summary = result.summary;
    await this.board.serial(async () => {
      const task = this.board.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      copy.failures = 0;
      delete copy.consumed;
      delete copy.transientFailures;
      delete copy.lastError;
      copy.summary = result.summary;
      const body = `${stripResult(answer) || result.summary}\n\n<sub>${this.board.config.botLogin} · ${record.driver}${mode === "review" && headSha !== undefined ? ` · reviewed ${headSha.slice(0, 7)}` : ""}</sub>`;
      if (mode === "review") {
        await this.board.addEffect(key, "review", { body, ...(headSha !== undefined && { commitId: headSha }) });
        if (headSha !== undefined) copy.reviewedSha = headSha;
      } else {
        await this.board.addEffect(key, "comment", { body });
      }
      copy.stage = "done";
      if (copy.pending.length > 0) {
        copy.stage = "queued";
        copy.nextRunAt = this.board.now();
      }
      await this.board.save(copy);
      this.board.log("info", `${key} attempt ${record.n}: ${mode} ${result.status}`);
    });
    this.records.get(key)?.step("result", "completed", `${mode} posted`);
    this.endRecord(key, result.status, result.summary);
    if (mode === "review" && headSha !== undefined) {
      if (result.changes === true) await this.intake.selfReview(key, stripResult(answer) || result.summary, headSha);
      else if (result.changes === false) await this.merges.approve(key, headSha);
    }
  }

  private async endBlocked(key: string, record: AttemptRecord, message: string): Promise<void> {
    record.endedAt = this.board.now();
    record.outcome = "blocked";
    record.summary = message;
    await this.board.serial(async () => {
      const task = this.board.store.tasks.get(key);
      if (task === undefined || task.stage !== "running") return;
      const copy = structuredClone(task);
      Object.assign(copy.history.at(-1) ?? {}, record);
      copy.stage = "blocked";
      copy.summary = message;
      await this.board.addEffect(key, "comment", { body: message });
      await this.board.save(copy);
    });
    this.endRecord(key, "blocked", message);
  }

  private async failAttempt(key: string, record: AttemptRecord, consumed: string[], error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    record.endedAt = this.board.now();
    record.error = message;
    record.outcome = message.startsWith("stalled") ? "stalled" : error instanceof Cancelled ? "interrupted" : "failed";
    this.endRecord(key, this.board.stopped ? "interrupted" : record.outcome, undefined, message);
    await this.board.serial(async () => {
      const task = this.board.store.tasks.get(key);
      if (task === undefined) return;
      const copy = structuredClone(task);
      Object.assign(copy.history.find((h) => h.n === record.n && h.startedAt === record.startedAt) ?? {}, record);
      delete copy.consumed;
      if (copy.stage !== "running") {
        // Cancelled, closed or merged meanwhile: the stage already says why.
        await this.board.save(copy);
        return;
      }
      if (error instanceof Cancelled || this.board.stopped) {
        copy.pending = [...consumed, ...copy.pending];
        copy.stage = this.board.stopped ? "running" : "cancelled"; // running → recovered on next start
        if (!this.board.stopped) await this.board.dropEffects(key, message);
        await this.board.save(copy);
        return;
      }
      copy.pending = [...consumed, ...copy.pending];
      copy.lastError = message;
      // A GitHub outage or network blip says nothing about the task: back off, but do not spend an attempt on it.
      const transient = isTransient(error) && (copy.transientFailures ?? 0) < MAX_TRANSIENT_RETRIES;
      if (transient) copy.transientFailures = (copy.transientFailures ?? 0) + 1;
      else copy.failures += 1;
      if (transient) {
        copy.stage = "queued";
        copy.nextRunAt = this.board.now() + failureBackoffMs(copy.transientFailures!, this.board.config.maxRetryBackoffMs);
      } else if (copy.failures >= this.board.config.maxAttempts) {
        copy.stage = "blocked";
        await this.board.addEffect(key, "comment", { body: `I could not finish this after ${copy.failures} attempts. Last error:\n\n\`\`\`\n${message.slice(0, 1500)}\n\`\`\`\n\nMention me again to retry.` });
      } else {
        copy.stage = "queued";
        copy.nextRunAt = this.board.now() + failureBackoffMs(copy.failures, this.board.config.maxRetryBackoffMs);
      }
      await this.board.save(copy);
      this.board.log("warn", `${key} attempt ${record.n} failed (${copy.failures}/${this.board.config.maxAttempts}): ${message}`);
    });
  }

  /**
   * Failed checks, with logs saved in the checkout: on the commit last pushed
   * for this task, else (a red branch not yet fixed) on the red commit.
   */
  private async ciContext(task: Task, checkout: string): Promise<{ entries: CiPromptEntry[]; sha: string }> {
    const sha = task.pushedSha !== undefined && task.prNumber !== undefined ? task.pushedSha : task.brokenSha;
    if (sha === undefined) return { entries: [], sha: "" };
    try {
      const entries = ciForPrompt(await this.tracker.ciFailures(task.repo, sha), checkout);
      return { entries, sha: entries.length > 0 ? sha : "" };
    } catch (error) {
      this.board.log("warn", `${task.key}: cannot read CI results for ${sha}: ${error instanceof Error ? error.message : String(error)}`);
      return { entries: [], sha: "" };
    }
  }

  /** Start recording an attempt; a recorder failure is logged and never stops the work. */
  private beginRecord(task: Task, record: AttemptRecord): AttemptLog | undefined {
    try {
      const log = this.recorder?.begin(task, record);
      if (log !== undefined) this.records.set(task.key, log);
      return log;
    } catch (error) {
      this.board.log("warn", `${task.key}: cannot record the attempt: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private endRecord(key: string, outcome: NonNullable<AttemptRecord["outcome"]>, summary?: string, error?: string): void {
    const log = this.records.get(key);
    this.records.delete(key);
    log?.end(outcome, summary, error);
  }
}

function describeKind(kind: TriggerKind, isPr = false): string {
  switch (kind) {
    case "labeled":
      // A labeled pull request is a handoff (e.g. from the autodev workflow): its work is done, keep it mergeable.
      return isPr
        ? "This pull request was handed to you. Keep it mergeable: make its CI pass, answer review feedback, and resolve conflicts with the base branch. Do not widen its scope."
        : "The issue was labeled for you: resolve it.";
    case "checks_failed":
      return "CI failed on your last push. Find the failing checks (run the test suite locally), and fix them.";
    case "review":
      return "Review feedback arrived on the pull request: address it.";
    case "opened":
      return "A new issue was opened: answer it.";
    case "pushed":
      return "New commits arrived on this pull request: review them.";
    default:
      return "";
  }
}
