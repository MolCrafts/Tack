/**
 * The batch runner (spec §10): one Tack host process producing questions for
 * many requests at once. Each item is one flow task (Stage01 request → task
 * directory) driven by one controller session on the configured harness.
 * State lives in `<batch dir>/state.json`; a restarted runner resumes every
 * unfinished session by its harness's own resume.
 *
 * The runner prepares Stage01 itself (the request is the item's), then hands
 * the task to the controller. After every turn it decides from facts on disk,
 * never from the model's wording: finished (Stage08 recorded final_publication
 * or final_freeze in inputs/input-manifest.json) · an open taskforge_decide request
 * (answered with the recommendation when the policy is accept-recommendation,
 * otherwise needs-user until `batch reply`) · waiting-jobs (jobs in progress: their notice wakes
 * the session) · idle (nudged a bounded number of times, then stalled). A
 * failed or stalled item gives its place to the next one; a reply takes it up
 * again on the same session.
 *
 * Every item is a run in molab's workspace format (./lab.ts): the workspace
 * enclosing the batch directory, else the one enclosing the working
 * directory, else the working directory. The task directory lives in the
 * project's `work/`; each controller session is one attempt of the run.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { report, reportNative } from "@tack/devkit";
import { Host, isQuotaTurn, type Session, type Turn } from "@tack/harness";
import { accountKey, resolveAccount } from "../shared/accounts.js";
import * as plugin from "../index.js";
import { finalDelivery, openDecisions } from "../author/tools.js";
import { loadConfig, type TaskforgeConfig } from "../shared/config.js";
import { expectsNotice, openJobs } from "../shared/jobs.js";
import { clearStop, stopTask } from "../shared/stop.js";
import { appendJsonl, readJson, writeJson } from "../shared/task.js";
import { intakePrepare } from "../flow/intake.js";
import { ANALYSIS_THRESHOLD } from "../flow/validation.js";
import { findWorkspaceRoot, type Execution, type Run, type TerminalStatus } from "@tack/lab";
import { endAttempt, itemRun, itemWorkDir, startAttempt, syncItem } from "./lab.js";

export interface BatchItem {
  /** The item's name in this batch. */
  id: string;
  /** The Stage01 request (taskforge_intake prepare): an object, or the path of a JSON file holding it. */
  request: Record<string, unknown> | string;
  /** Where Stage08 delivers the question (default `<batch dir>/delivery/<id>`). */
  delivery_dir?: string;
  /** The research goal, in the controller's words (optional). */
  goal?: string;
}

export interface BatchManifest {
  name: string;
  dir: string;
  concurrency?: number;
  /** The controller session; its model account is the config's `controllerAccount` (followed when it changes). */
  controller: { harness: string; model?: string; effort?: string };
  policy?: { autoAccept?: boolean; maxNudges?: number; maxRetries?: number };
  items: BatchItem[];
}

export type ItemStatus = "pending" | "running" | "waiting-jobs" | "needs-user" | "idle" | "stalled" | "failed" | "done";

export interface ItemState {
  id: string;
  /** The task directory, once Stage01 prepare made it. */
  task?: string;
  /** The item's run directory in the workspace. */
  run?: string;
  delivery: string;
  status: ItemStatus;
  /** `published` or `frozen` once Stage08 delivered. */
  signal?: string;
  sessionId?: string;
  /** The DSH session the item belongs to, when the batch runs in tack web (../dsh.ts). */
  dshSessionId?: string;
  record?: string;
  /** The model account the controller session runs on ("login": the CLI's own) and the config entry it came from. */
  account?: string;
  accountKey?: string;
  turns: number;
  nudges: number;
  retries: number;
  inTurn: boolean;
  startedAt?: string;
  finishedAt?: string;
  lastTurn?: { at: string; status: string; answer?: string; error?: string };
  note?: string;
}

export interface BatchState {
  name: string;
  updatedAt: string;
  items: Record<string, ItemState>;
}

const SETTLED: ItemStatus[] = ["done", "failed", "stalled", "needs-user"];

/** Passes in a row a waiting item must have nothing to wait for: the turn of a notice just taken may be about to start. */
const QUIET_PASSES = 2;
/** How often a reply is tried on an item whose session does not open. */
const REPLY_ATTEMPTS = 3;
const MAX_NUDGES = 3;

const NUDGE =
  "[operator] 请按流程继续推进当前任务。若在等待计算或盲解，确认它们已提交后结束本轮；若需要用户决定，请用 taskforge_decide 提出（附推荐项）；若已达到执行范围的完成标准，请用 taskforge_publish 冻结或发布到交付目录，并给出最终报告。";

export const RESUME_TEXT =
  "[operator] 主机进程曾重启，上一轮可能被中断。请先用 `tack taskforge task status`（或 taskforge_research status、taskforge_solve status）恢复上下文：当前阶段、题包版本、盲解轮次、作业与未决决定；核对最后一步是否完成，然后按流程继续。";

const FRESH_TEXT =
  "[operator] 本任务此前在另一个会话中进行，该会话的记录已不存在，由你接手。以上是任务说明；已完成的部分都在任务目录中。请先用 taskforge_research status、taskforge_solve status 和任务目录中的文件核对当前阶段、题包版本、盲解轮次、作业与未决决定，不要重做已完成的步骤，然后按流程继续。";

/** Whether an engine refused to resume because it no longer has the conversation (Claude Code's and Codex's words). Any other refusal may pass, and the conversation is kept. */
const isLostConversation = (error: unknown): boolean => /no conversation\b|no rollout found|thread not found/iu.test(error instanceof Error ? error.message : String(error));

/** A name-based UUID (RFC 4122 version 5 layout over SHA-1): the same batch and item always name the same task. */
export function itemTaskId(batch: string, item: string): string {
  const hash = createHash("sha1").update(`taskforge-batch\0${batch}\0${item}`).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The item's Stage01 request: `artifact_root` is the item's work directory
 * (./lab.ts, `itemWorkDir`), and without a task_id the task id is the batch's
 * name-based one for the item.
 */
export function itemRequest(batch: string, item: BatchItem, workDir: string): Record<string, unknown> {
  const request = typeof item.request === "string" ? (JSON.parse(readFileSync(resolve(item.request), "utf8")) as Record<string, unknown>) : { ...item.request };
  request.task_id ??= itemTaskId(batch, item.id);
  request.artifact_root = workDir;
  return request;
}

/** The task directory of an item (`<work dir>/<task_id>`). */
export function itemTask(batch: string, item: BatchItem, workDir: string): string {
  return join(workDir, String(itemRequest(batch, item, workDir).task_id));
}

/**
 * The launch prompt: TaskFoundry's quick-start prompt with this task's values
 * filled in. Stage01 prepare has run; the controller continues from the
 * environment check (taskforge_intake finalize).
 */
export function launchMessage(item: BatchItem, task: string, delivery: string, config: TaskforgeConfig): string {
  const question = readJson<Record<string, unknown>>(join(task, "inputs", "question-config.json")) ?? {};
  const execution = (question.execution ?? {}) as Record<string, unknown>;
  const validation = (question.validation ?? {}) as Record<string, unknown>;
  const researcher = (question.researcher ?? {}) as Record<string, unknown>;
  const materials = ((question.materials ?? []) as { stored?: string }[]).map((material) => material.stored).filter((path): path is string => typeof path === "string");
  const requirements = (question.requirements ?? {}) as Record<string, unknown>;
  const scope = execution.mode === "author-only" ? "只出题" : execution.mode === "validate-only" ? "复评现有题包" : "出题并验证";
  return `请基于以下配置启动完整的科学题目生产流程。

【任务目标】
${item.goal ?? "请从参考材料中提炼研究背景和目标判断，生成一道可独立作答、可验证、具有明确科学难度目标的题目。"}

【本次配置】
- 任务目录：${task}（Stage01 prepare 已完成，配置见 inputs/question-config.json）
- 任务编号：${String(question.task_id ?? item.id)}；题目编号：${String(question.question_id ?? "")}
- 参考材料：${materials.length > 0 ? materials.map((path) => `${task}/${path}`).join("、") : "见 inputs/materials/"}
- 题目类型：${String(execution.question_type ?? "")}（Skill 快照在 ${task}/skillbank/）
- 执行范围：${scope}
- 交付目录：${delivery}（Stage08 taskforge_publish 的 output_dir）${Object.keys(requirements).length > 0 ? `\n- 其他要求：${JSON.stringify(requirements)}` : ""}

【验证配置】
如果执行范围为“只出题”，请忽略本节。
- 盲解执行服务：taskforge_solve（Researcher harness ${String(researcher.harness ?? config.solver.harness)}，模型 ${String(researcher.model ?? config.solver.model)}${config.solver.effort ? `，推理强度 ${config.solver.effort}` : ""}）
- 计划：${JSON.stringify(validation)}
${validation.mode === "evaluation" ? "正式评测按模型跑满固定次数，复核后提交 evaluation_complete。" : `- 分析阈值：${String(validation.analysis_threshold ?? ANALYSIS_THRESHOLD)}（有效得分严格高于它进入原因分析）
- 最大盲解轮数：${String(validation.max_blind_rounds ?? 3)}`}

【启动规则】
1. 先检查材料、题型、执行范围、交付目录、验证配置和运行环境，用 taskforge_intake finalize 记录环境检查；不要直接写题。
2. 如果信息缺失或互相矛盾，先用 taskforge_decide 列出问题和推荐项，等待答复。
3. 检查通过后按流程推进：taskforge_brief → taskforge_author → taskforge_blind（盲解经 taskforge_solve）→ 必要时 taskforge_experience / taskforge_reconstruct → taskforge_publish。
4. 验证时区分科学解题失败与平台、网络、模型或运行环境故障。
5. 如果题目过于简单或不可解，先解释证据和原因，再提出修改方案；任何修改都必须重新验证。
6. 只有题包、验证证据、必要的修订记录都满足要求，并由 taskforge_publish 交付到交付目录后，才报告完成。

现在请先返回：
- 启动检查结果
- 仍需我补充的信息
- 你准备进入的下一阶段`;
}

/**
 * What a host that runs batches (tack web, ../dsh.ts) learns from the runner.
 * Every hook is optional and never stops the item when it throws.
 */
export interface BatchHooks {
  /** The DSH session an item belongs to; asked before each attempt, kept in the item's state. */
  session?(item: BatchItem, state: ItemState): Promise<string | undefined>;
  /** An attempt (one controller session run) started or ended. */
  attemptStarted?(id: string, state: ItemState): void;
  attemptEnded?(id: string, status: TerminalStatus, error?: string): void;
  /** A line of the batch's event log. */
  event?(id: string, line: Record<string, unknown>): void;
  /** The batch state was saved. */
  changed?(state: BatchState): void;
}

export class BatchRunner {
  config: TaskforgeConfig;
  state: BatchState;
  private readonly sessions = new Map<string, Session>();
  /** Items whose session is being opened: they hold their place already. */
  private readonly opening = new Set<string>();
  /** Turns to send again after a service error, by item. */
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly attempts = new Map<string, { run: Run; execution: Execution; stopAlive: () => void }>();
  /** The workspace the items' runs are written to. */
  readonly root: string;
  private readonly statePath: string;
  /** Consecutive passes a waiting item had neither a job nor a notice to wait for, by item. */
  private readonly quiet = new Map<string, number>();
  /** How often each inbox file failed to reopen its item. */
  private readonly replyFailures = new Map<string, number>();
  private stopped = false;
  /** The loop of `run()`, and what ends its sleep. */
  private loop: Promise<void> | undefined;
  private wakeLoop: () => void = () => {};

  constructor(
    readonly manifest: BatchManifest,
    private readonly hooks: BatchHooks = {},
    readonly host: Host = new Host(),
  ) {
    this.config = loadConfig();
    mkdirSync(manifest.dir, { recursive: true });
    this.root = findWorkspaceRoot(manifest.dir) ?? findWorkspaceRoot(process.cwd()) ?? process.cwd();
    this.statePath = join(manifest.dir, "state.json");
    this.state = readJson<BatchState>(this.statePath) ?? { name: manifest.name, updatedAt: new Date().toISOString(), items: {} };
    for (const item of manifest.items) {
      this.state.items[item.id] ??= { id: item.id, delivery: resolve(item.delivery_dir ?? join(manifest.dir, "delivery", item.id)), status: "pending", turns: 0, nudges: 0, retries: 0, inTurn: false };
    }
    this.save();
  }

  private save(): void {
    this.state.updatedAt = new Date().toISOString();
    writeJson(this.statePath, this.state);
    this.hook(() => this.hooks.changed?.(this.state));
  }

  private hook(call: () => void): void {
    try {
      call();
    } catch (error) {
      appendJsonl(join(this.manifest.dir, "events.jsonl"), { at: new Date().toISOString(), type: "hook-error", error: String(error) });
    }
  }

  /** Every item's id and state, in manifest order. */
  items(): ItemState[] {
    return this.manifest.items.map((item) => this.state.items[item.id]!).filter((state) => state !== undefined);
  }

  private log(id: string, event: Record<string, unknown>): void {
    const line = { at: new Date().toISOString(), item: id, ...event };
    appendJsonl(join(this.manifest.dir, "events.jsonl"), line);
    this.hook(() => this.hooks.event?.(id, line));
    const attempt = this.attempts.get(id);
    if (attempt !== undefined && !attempt.execution.sealed) attempt.execution.log(JSON.stringify(line));
  }

  /** Refresh the item's workspace record from its task directory; a failure here never stops the item. */
  private sync(id: string): void {
    const attempt = this.attempts.get(id);
    const task = this.state.items[id]?.task;
    if (attempt === undefined || task === undefined) return;
    try {
      syncItem(attempt.run, attempt.execution, task);
    } catch (error) {
      appendJsonl(join(this.manifest.dir, "events.jsonl"), { at: new Date().toISOString(), item: id, type: "record-error", error: String(error) });
    }
  }

  /** Seal the item's attempt. */
  private endAttempt(id: string, status: TerminalStatus, error?: string): void {
    const attempt = this.attempts.get(id);
    if (attempt === undefined) return;
    this.sync(id);
    this.attempts.delete(id);
    attempt.stopAlive();
    endAttempt(attempt.execution, status, error);
    this.hook(() => this.hooks.attemptEnded?.(id, status, error));
  }

  /** The tools only: one watcher serves every batch of the process (../web/service.ts). */
  async init(): Promise<void> {
    await this.host.plugin(plugin as never, { watch: false });
  }

  private active(): number {
    return new Set([...this.sessions.keys(), ...this.opening]).size;
  }

  /**
   * Run what a timer or a session event asks for. An error there has no caller:
   * unhandled, it would end `tack web` with every other batch, so it stops this
   * item only, and a person decides.
   */
  private guard(state: ItemState, work: () => void | Promise<void>): void {
    void (async () => work())().catch((error: unknown) => this.fault(state, error));
  }

  private fault(state: ItemState, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    try {
      const session = this.sessions.get(state.id);
      if (session !== undefined) {
        state.inTurn = false;
        state.status = "needs-user";
        state.note = `the batch runner failed on this item: ${message}; reply to it to continue`;
        // A dead session cannot take the reply: without one, the reply resumes it.
        if (dead(session)) this.guard(state, () => this.close(state.id, "failed", { force: true, error: message }));
      }
      this.save();
      this.log(state.id, { type: "runner-error", error: message });
    } catch (failure) {
      console.error(`[taskforge] ${this.manifest.name}/${state.id}: ${message}; and it could not be recorded: ${String(failure)}`);
    }
  }

  /** Start or resume items up to the concurrency limit. */
  async fill(): Promise<void> {
    const limit = this.manifest.concurrency ?? 2;
    for (const item of this.manifest.items) {
      if (this.stopped || this.active() >= limit) return;
      const state = this.state.items[item.id]!;
      if (this.sessions.has(item.id) || this.opening.has(item.id) || SETTLED.includes(state.status)) continue;
      try {
        await this.open(item, state);
      } catch (error) {
        this.openFailed(state, error);
      }
    }
  }

  private openFailed(state: ItemState, error: unknown): void {
    state.status = "failed";
    state.note = error instanceof Error ? error.message : String(error);
    this.log(state.id, { type: "open-failed", error: state.note });
    this.save();
  }

  /** Close the item's session and resume it (on the account the config names now); the item keeps its place. */
  private async reopen(item: BatchItem, state: ItemState): Promise<boolean> {
    this.opening.add(item.id);
    try {
      await this.close(item.id, "interrupted", { force: true });
      await this.open(item, state);
      return this.sessions.has(item.id);
    } catch (error) {
      this.openFailed(state, error);
      return false;
    } finally {
      this.opening.delete(item.id);
    }
  }

  private async open(item: BatchItem, state: ItemState): Promise<void> {
    this.opening.add(item.id);
    try {
      await this.openSession(item, state);
    } finally {
      this.opening.delete(item.id);
    }
  }

  /** Resume the item's conversation, or start one; one that the engine has lost is replaced, as the flow's state is in the task. */
  private async openSession(item: BatchItem, state: ItemState): Promise<void> {
    try {
      await this.startSession(item, state);
    } catch (error) {
      if (state.sessionId === undefined || !isLostConversation(error)) throw error;
      this.log(item.id, { type: "session-lost", session: state.sessionId, error: String(error) });
      delete state.sessionId;
      delete state.record; // the old one keeps what it holds
      await this.startSession(item, state, true);
    }
  }

  private async startSession(item: BatchItem, state: ItemState, replacing = false): Promise<void> {
    // Stage01 prepare, once: a restarted runner finds the task's question config and leaves its snapshots alone.
    const run = itemRun(this.root, this.manifest.name, item.id);
    state.run = run.dir;
    const work = itemWorkDir(run, item.id);
    const task = state.task ?? itemTask(this.manifest.name, item, work);
    if (!existsSync(join(task, "inputs", "question-config.json"))) {
      const prepared = await intakePrepare(itemRequest(this.manifest.name, item, work));
      this.log(item.id, { type: "intake-prepared", task: prepared.task_dir, question_id: prepared.question_id });
    }
    state.task = task;
    clearStop(task); // opened again on a person's word, or by running its batch
    if (this.hooks.session !== undefined) {
      try {
        const bound = await this.hooks.session(item, state);
        if (bound !== undefined) state.dshSessionId = bound;
      } catch (error) {
        this.log(item.id, { type: "session-error", error: String(error) });
      }
    }
    this.save();
    const controller = this.manifest.controller;
    const resume = state.sessionId;
    state.record ??= join(task, "records", `${controller.harness}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
    // The account is whatever the config names now; the operator switches it there (e.g. to another wagent account).
    // Codex keeps the provider a thread was created with: a thread started on the CLI's own login stays on it.
    const ref = resume !== undefined && state.account === "login" ? undefined : this.config.controllerAccount;
    const account = resolveAccount(ref, controller.harness);
    state.account = account?.id ?? "login";
    state.accountKey = accountKey(this.config.controllerAccount);
    const session = await this.host.start({
      harness: controller.harness, cwd: task, record: state.record,
      ...(account !== undefined && { account }),
      ...(controller.model !== undefined && { model: controller.model }),
      ...(controller.effort !== undefined && { effort: controller.effort }),
      permissions: "full",
      ...(resume !== undefined && { resume }),
    });
    // Stopped or cancelled while it was starting.
    if (this.stopped || state.status === "failed") return session.close({ force: true });
    this.sessions.set(item.id, session);
    const execution = startAttempt(run, { batch: this.manifest.name, item: item.id, task_dir: task, harness: controller.harness, harness_session_id: session.id });
    this.attempts.set(item.id, { run, execution, stopAlive: execution.keepAlive() });
    this.hook(() => this.hooks.attemptStarted?.(item.id, state));
    this.sync(item.id);
    state.sessionId = session.id;
    state.startedAt ??= new Date().toISOString();
    this.log(item.id, { type: resume === undefined ? "started" : "resumed", session: session.id, account: state.account ?? "login" });
    if (resume === undefined) this.turn(item, state, [launchMessage(item, task, state.delivery, this.config), ...(replacing ? [FRESH_TEXT] : [])].join("\n\n"));
    else if (state.inTurn || ["running", "idle"].includes(state.status)) this.turn(item, state, RESUME_TEXT);
    else {
      state.status = "waiting-jobs";
      this.save();
    }
    // Notices from the watcher arrive as turns too; track them.
    session.on(reportNative(session.id, controller.harness, "taskforge"));
    session.on((event) => this.guard(state, () => {
      if (event.type === "turn.start" || event.type === "turn.end") {
        report({
          id: session.id, kind: "agent", name: item.id, plugin: "taskforge",
          ...(state.dshSessionId !== undefined && { session: state.dshSessionId }),
          ...(event.type === "turn.end" && { outcome: event.turn.status === "completed" ? "ok" : event.turn.status === "interrupted" ? "cancelled" : "failed" }),
        });
      }
      if (event.type === "turn.start") {
        state.inTurn = true;
        state.status = "running";
        delete state.note; // a note explains a stop; a new turn ends it
        this.save();
      }
      if (event.type === "turn.end") return this.afterTurn(item, state, event.turn);
    }));
  }

  /** Send one message (the session queues it behind a running turn). */
  private turn(item: BatchItem, state: ItemState, text: string): void {
    const session = this.sessions.get(item.id);
    if (session === undefined) return;
    state.inTurn = true;
    state.status = "running";
    this.save();
    this.log(item.id, { type: "send", text: text.slice(0, 400) });
    session.send(text).catch((error: unknown) => {
      if (this.sessions.get(item.id) === session) this.fault(state, error); // else it was closed under the message
    });
  }

  /** The turn failed on the service's side: go on where it stopped, on a resumed session when this one died with it. */
  private async retry(item: BatchItem, state: ItemState): Promise<void> {
    const session = this.sessions.get(item.id);
    if (session === undefined) return;
    if (!dead(session)) this.turn(item, state, "[operator] 上一轮因服务错误中断。请继续当前步骤。");
    else await this.reopen(item, state);
  }

  private async afterTurn(item: BatchItem, state: ItemState, turn: Turn): Promise<void> {
    state.turns++;
    state.inTurn = false;
    state.lastTurn = { at: new Date().toISOString(), status: turn.status, ...(turn.answer !== undefined && { answer: turn.answer.slice(-2000) }), ...(turn.error !== undefined && { error: turn.error }) };
    this.log(item.id, { type: "turn-end", status: turn.status, error: turn.error ?? null, answer: turn.answer?.slice(-600) ?? null });
    this.sync(item.id);
    const session = this.sessions.get(item.id);
    if (session === undefined) return;
    const policy = { autoAccept: true, maxRetries: 5, ...this.manifest.policy };
    if (turn.status === "failed") {
      if (isQuotaTurn(turn)) {
        // Out of quota: no retries on the same account; wait for the operator to switch accounts in the config.
        state.status = "needs-user";
        state.note = `the model account ${state.account ?? "login"} is out of quota; switch controllerAccount in the config to continue`;
        this.save();
        this.log(item.id, { type: "account-exhausted", account: state.account ?? "login", error: turn.error?.slice(0, 300) ?? null });
        return;
      }
      if (state.retries < policy.maxRetries) {
        state.retries++;
        this.save();
        const wait = Math.min(600, 30 * 2 ** state.retries);
        this.log(item.id, { type: "retry", in_seconds: wait });
        this.retries.set(item.id, setTimeout(() => this.guard(state, () => this.retry(item, state)), wait * 1000));
        return;
      }
      state.status = "failed";
      state.note = turn.error;
      this.save();
      await this.close(item.id, "failed", { force: true, ...(turn.error !== undefined && { error: turn.error }) });
      await this.fill();
      return;
    }
    if (turn.status === "completed") state.retries = 0; // the limit is on failures in a row
    if (session.status() === "running") return; // a queued message (e.g. a notice) is already being handled
    const task = state.task!;
    const delivery = finalDelivery(task);
    if (delivery !== undefined) {
      state.status = "done";
      state.signal = delivery.signal;
      state.finishedAt = new Date().toISOString();
      this.save();
      this.log(item.id, { type: "finished", signal: delivery.signal });
      await this.close(item.id, "succeeded");
      await this.fill();
      return;
    }
    const decisions = openDecisions(task);
    if (decisions.length > 0) {
      const decision = decisions[0]!;
      if (decision.kind === "operator_action") {
        // Only the operator can act on this; never answered automatically, never nudged.
        state.status = "needs-user";
        state.note = `waiting for the operator: ${String(decision.question).slice(0, 200)}`;
        this.save();
        this.log(item.id, { type: "needs-operator", decision: decision.id });
        return;
      }
      if (policy.autoAccept) {
        const option = (decision.options as { id: string; label: string }[]).find((candidate) => candidate.id === decision.recommendation);
        appendJsonl(join(task, "decisions.jsonl"), { type: "answer", id: decision.id, at: new Date().toISOString(), choice: decision.recommendation, by: "operator (accept-recommendation policy)" });
        state.status = "running";
        this.save();
        this.turn(item, state, `[operator] 决定 ${String(decision.id)}：采用你推荐的方案 ${String(decision.recommendation)}（${option?.label ?? ""}）。若该方案需要操作员或运行环境先完成某项操作，收到完成通知之前不要重复会因此失败的步骤；其余按此继续。`);
        return;
      }
      state.status = "needs-user";
      state.note = `waiting for the user's decision ${String(decision.id)}: ${String(decision.question).slice(0, 200)}`;
      this.save();
      return;
    }
    if (openJobs(this.config, task).length > 0) {
      state.status = "waiting-jobs";
      state.nudges = 0;
      this.save();
      return;
    }
    await this.remind(item, state);
  }

  /** Nothing is running for the item and nothing is on its way: remind it a bounded number of times, then give its place to the next one. */
  private async remind(item: BatchItem, state: ItemState): Promise<void> {
    const maxNudges = this.manifest.policy?.maxNudges ?? MAX_NUDGES;
    if (state.nudges < maxNudges) {
      state.nudges++;
      state.status = "idle";
      this.save();
      this.turn(item, state, NUDGE);
      return;
    }
    state.status = "stalled";
    state.note = `no progress after ${maxNudges} reminders; reply to it to continue`;
    this.save();
    this.log(item.id, { type: "stalled" });
    await this.close(item.id, "failed", { error: state.note });
    await this.fill();
  }

  /**
   * Remind the items that wait for jobs and have none left: the job was lost,
   * or its notice went to a session that has ended since. Nothing else would
   * ever wake them.
   */
  async wake(): Promise<void> {
    for (const item of this.manifest.items) {
      const state = this.state.items[item.id]!;
      const session = this.sessions.get(item.id);
      const quiet = state.status === "waiting-jobs" && !state.inTurn && session !== undefined && session.status() !== "running" && !expectsNotice(this.config, state.task!, state.sessionId);
      const passes = quiet ? (this.quiet.get(item.id) ?? 0) + 1 : 0;
      this.quiet.set(item.id, passes);
      if (passes < QUIET_PASSES) continue;
      this.quiet.delete(item.id);
      this.log(item.id, { type: "nothing-to-wait-for" });
      await this.remind(item, state);
    }
  }

  /**
   * Follow the config file: when `controllerAccount` changes, each session
   * moves to the new account at its next turn boundary (closed and resumed on
   * it — the same conversation) and, if it had stopped for want of quota,
   * continues.
   */
  async followConfig(): Promise<void> {
    let next: TaskforgeConfig;
    try {
      next = loadConfig();
    } catch (error) {
      this.log("*", { type: "config-error", error: String(error) });
      return;
    }
    this.config = next;
    const key = accountKey(next.controllerAccount);
    for (const item of this.manifest.items) {
      const state = this.state.items[item.id];
      if (state === undefined || state.accountKey === undefined || state.accountKey === key) continue;
      if (["done", "pending"].includes(state.status) || this.opening.has(item.id)) continue;
      const session = this.sessions.get(item.id);
      if (session === undefined && SETTLED.includes(state.status)) continue; // it opens on the new account if it is taken up again
      if (session !== undefined && session.status() === "running") continue; // at the turn's end
      const stopped = state.status === "needs-user" && (state.note ?? "").includes("out of quota");
      const from = state.account;
      if (state.account === "login" && state.sessionId !== undefined) {
        this.log(item.id, { type: "account-unchanged", reason: "a session started on the CLI's own login keeps it" });
        state.accountKey = key;
        continue;
      }
      if (!(await this.reopen(item, state))) continue;
      this.log(item.id, { type: "account-switched", from: from ?? "login", to: state.account ?? "login" });
      if (stopped) {
        state.retries = 0;
        this.turn(item, state, "[operator] 上一轮因模型账号额度用尽中断，现已换用另一个账号接着同一会话。请继续当前步骤。");
      }
    }
  }

  /** User replies dropped into `<dir>/inbox/` (by `tack taskforge batch reply`). */
  async inbox(): Promise<void> {
    const dir = join(this.manifest.dir, "inbox");
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
      const path = join(dir, name);
      const message = readReply(path);
      if (message === undefined) {
        this.log("*", { type: "reply-unreadable", file: name });
        renameSync(path, `${path}.failed`);
        continue;
      }
      const item = this.manifest.items.find((candidate) => candidate.id === message.item);
      const state = item === undefined ? undefined : this.state.items[item.id];
      if (item === undefined || state === undefined) {
        rmSync(path);
        continue;
      }
      if (state.status === "done") {
        this.log(item.id, { type: "reply-refused", reason: "the item is delivered", text: message.text.slice(0, 400) });
        rmSync(path);
        continue;
      }
      if (!this.sessions.has(item.id)) {
        if (["needs-user", "stalled", "failed"].includes(state.status)) {
          state.status = "pending";
          state.nudges = 0;
          state.retries = 0;
          await this.open(item, state).catch((error: unknown) => {
            this.openFailed(state, error);
            this.setAside(path);
          });
        }
        if (!this.sessions.has(item.id)) continue;
      }
      this.replyFailures.delete(path);
      if (message.decision !== undefined && state.task !== undefined) {
        appendJsonl(join(state.task, "decisions.jsonl"), { type: "answer", id: message.decision, at: new Date().toISOString(), choice: message.text, by: "user" });
      }
      rmSync(path);
      state.nudges = 0;
      this.turn(item, state, message.text);
    }
  }

  /** A reply whose item does not open is tried again at the next passes, then kept beside the inbox: it would hold the batch open for good. */
  private setAside(path: string): void {
    const failures = (this.replyFailures.get(path) ?? 0) + 1;
    this.replyFailures.set(path, failures);
    if (failures < REPLY_ATTEMPTS || !existsSync(path)) return;
    this.replyFailures.delete(path);
    renameSync(path, `${path}.failed`);
  }

  /** Close the item's session and seal its attempt (interrupted unless the item finished). */
  private async close(id: string, status: TerminalStatus = "interrupted", options: { force?: boolean; error?: string } = {}): Promise<void> {
    clearTimeout(this.retries.get(id));
    this.retries.delete(id);
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    await session?.close({ force: options.force === true }).catch(() => undefined);
    this.endAttempt(id, status, options.error);
  }

  /** Put a person's stop on an item's task: its jobs are cancelled and its validation plan starts nothing more. */
  private async stopItemTask(state: ItemState, reason: string): Promise<void> {
    if (state.task === undefined) return;
    const { cancelled, errors } = await stopTask(this.config, state.task, reason);
    if (cancelled > 0 || errors.length > 0) this.log(state.id, { type: "jobs-cancelled", cancelled, ...(errors.length > 0 && { error: errors.join("; ") }) });
  }

  /** Stop one item for good (its owner cancelled it): the session closes, its jobs are cancelled, the item fails. A delivered item has nothing left to stop. */
  async cancelItem(id: string, reason = "cancelled by its owner"): Promise<boolean> {
    const state = this.state.items[id];
    if (state === undefined || state.status === "done") return false;
    state.status = "failed";
    state.note = reason;
    state.finishedAt = new Date().toISOString();
    this.save();
    this.log(id, { type: "cancelled", reason });
    await this.close(id, "interrupted", { force: true }); // now, not after the running turn
    await this.stopItemTask(state, reason); // once the session is gone and can submit nothing more
    return true;
  }

  done(): boolean {
    return this.active() === 0 && Object.values(this.state.items).every((item) => SETTLED.includes(item.status));
  }

  /** Run the batch until every item has settled, or `stop()`. */
  run(pollSeconds = 15): Promise<void> {
    this.loop = this.follow(pollSeconds);
    return this.loop;
  }

  private sleep(seconds: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, seconds * 1000);
      this.wakeLoop = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private pendingReplies(): boolean {
    const dir = join(this.manifest.dir, "inbox");
    return existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".json"));
  }

  private async follow(pollSeconds: number): Promise<void> {
    try {
      await this.init();
      await this.fill();
      while (!this.stopped) {
        await this.sleep(pollSeconds);
        if (this.stopped) break;
        await this.followConfig().catch((error: unknown) => this.log("*", { type: "config-error", error: String(error) }));
        await this.inbox().catch((error: unknown) => this.log("*", { type: "inbox-error", error: String(error) }));
        await this.wake().catch((error: unknown) => this.log("*", { type: "wake-error", error: String(error) }));
        await this.fill();
        if (this.done() && !this.pendingReplies()) break;
      }
    } finally {
      // Sessions are left only when the loop itself failed; nothing would follow them.
      for (const id of [...this.sessions.keys()]) await this.close(id, "interrupted", { force: true });
    }
  }

  /** Stop without waiting for turns: harness processes end now; sessions resume on the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.wakeLoop();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    await Promise.all([...this.sessions.values()].map((session) => session.close({ force: true }).catch(() => undefined)));
    this.sessions.clear();
    for (const id of [...this.attempts.keys()]) this.endAttempt(id, "interrupted", "the batch runner was stopped");
    await this.loop?.catch(() => undefined); // its error belongs to whoever called run()
  }
}

/** A session whose harness process is gone: it takes no more messages. */
function dead(session: Session): boolean {
  return ["failed", "closed"].includes(session.status());
}

/** A reply file, or undefined when it holds none. */
function readReply(path: string): { item: string; text: string; decision?: string } | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { item?: unknown; text?: unknown; decision?: unknown } | null;
    if (typeof value?.item !== "string" || typeof value.text !== "string") return undefined;
    return { item: value.item, text: value.text, ...(typeof value.decision === "string" && { decision: value.decision }) };
  } catch {
    return undefined;
  }
}

export function batchState(dir: string): BatchState | undefined {
  return readJson<BatchState>(join(dir, "state.json"));
}
