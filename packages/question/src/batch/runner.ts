/**
 * The batch runner (spec §10): one Tack host process authoring questions for
 * many materials at once. Each item is one controller session on the
 * configured harness, in its own task directory. State lives in
 * `<batch dir>/state.json`; a restarted runner resumes every unfinished
 * session by its harness's own resume.
 *
 * After every turn the runner decides from facts on disk, never from the
 * model's wording: finished (task.json done/blocked) · waiting-decision (an
 * open q_decide request: answered with the recommendation when the policy is
 * accept-recommendation) · waiting-jobs (jobs in progress: their notice wakes
 * the session) · idle (nudged a bounded number of times, then stalled).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Host, isQuotaError, type Session, type Turn } from "@tack/harness";
import { accountKey, resolveAccount } from "../shared/accounts.js";
import * as plugin from "../index.js";
import { loadConfig, type QuestionConfig } from "../shared/config.js";
import { openJobs } from "../shared/jobs.js";
import { appendJsonl, createTask, readJson, readJsonl, taskFile, updateTask, writeJson, type Scope } from "../shared/task.js";

export interface BatchItem {
  id: string;
  task_dir: string;
  materials: string[];
  outline?: string;
  scope: Scope;
  goal?: string;
  question_type?: string;
  question_id?: string;
  requirements?: Record<string, unknown>;
  blind?: { rounds?: number; timeout_sec?: number; threshold?: number };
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

export type ItemStatus = "pending" | "running" | "waiting-decision" | "waiting-jobs" | "needs-user" | "idle" | "stalled" | "failed" | "done" | "blocked";

export interface ItemState {
  id: string;
  task: string;
  status: ItemStatus;
  sessionId?: string;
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

const NUDGE =
  "[operator] 请按流程继续推进当前任务。若在等待计算或盲解，确认它们已提交后结束本轮；若需要用户决定，请用 q_decide 提出（附推荐项）；若已达到执行范围的完成标准，请用 q_task finish 交付并给出最终报告。";

export const RESUME_TEXT =
  "[operator] 主机进程曾重启，上一轮可能被中断。请先用 q_task status 恢复上下文（检查点、题包版本、作业、未决决定），核对最后一步是否完成，然后按流程继续。";

/**
 * The launch prompt: TaskFoundry's README quick-start prompt, verbatim, with
 * this task's values filled in (and the task directory, since the code
 * repository is replaced by the plugin's tools and its copied guidance).
 */
export function launchMessage(item: BatchItem, task: string, config: QuestionConfig): string {
  const file = taskFile(task);
  const materials = file.materials.map((material) => `${material.stored}`).join("、");
  const type = file.skill !== undefined ? `${file.skill.question_type}（已绑定 ${file.skill.bundle_id}/${file.skill.revision}，副本在任务目录 skillbank/）` : (item.question_type ?? "请根据材料推荐");
  return `请基于以下配置启动完整的科学题目生产流程。

【任务目标】
${item.goal ?? "请从参考材料中提炼研究背景和目标判断，生成一道可独立作答、可验证、具有明确科学难度目标的题目。"}

【本次配置】
- 参考材料：${task}/materials/ 下的 ${materials}
- 题目类型：${type}
- 题目大纲：${file.outline !== undefined ? `${task}/${file.outline}` : "（未提供）"}
- 产物位置：${task}（题包在 package/vN）
- 执行范围：${item.scope === "author" ? "只出题" : "出题并验证"}
- 代码仓库：本插件的工具（q_*）与随插件提供的 TaskFoundry 指导原文（见系统说明）${Object.keys(item.requirements ?? {}).length > 0 ? `\n- 其他要求：${JSON.stringify(item.requirements)}` : ""}

【验证配置】
如果执行范围为“出题并验证”，请使用以下配置；如果只出题，则忽略本节。
- Researcher harness：${config.solver.harness}
- 模型来源：${config.solver.account !== undefined ? "配置的模型账号" : config.solver.provider.baseUrl}
- 模型标识：${config.solver.model}${config.solver.effort ? `（推理强度 ${config.solver.effort}）` : ""}
- 单轮解题时限：${file.blind.timeout_sec} 秒
- 分析阈值：${file.blind.threshold}（有效得分严格高于它进入原因分析）
- 最大盲解轮数：${file.blind.rounds}

【启动规则】
1. 先检查材料、题型、大纲、产物位置、验证配置和时间边界；题型未定时先根据材料推荐，并向我解释预期题目、确认方向；不要直接写题。
2. 如果信息缺失或互相矛盾，先列出问题并等待我补充。
3. 检查通过后，先输出设计简报，再生成初版题包。
4. 验证时区分科学解题失败与平台、网络、模型或运行环境故障。
5. 如果题目过于简单或不可解，先解释证据和原因，再提出修改方案；任何修改都必须重新验证。
6. 只有题包、验证证据、必要的提示或修订记录都满足要求后，才报告完成。

现在请先返回：
- 启动检查结果
- 仍需我补充的信息
- 你准备进入的下一阶段`;
}

function openDecisions(task: string): Record<string, unknown>[] {
  const events = readJsonl<Record<string, unknown>>(join(task, "decisions.jsonl"));
  return events.filter((event) => event.type === "request" && !events.some((answer) => answer.type === "answer" && answer.id === event.id));
}

export class BatchRunner {
  readonly host = new Host();
  config: QuestionConfig;
  state: BatchState;
  private readonly sessions = new Map<string, Session>();
  private readonly statePath: string;
  private stopped = false;

  constructor(readonly manifest: BatchManifest) {
    this.config = loadConfig();
    mkdirSync(manifest.dir, { recursive: true });
    this.statePath = join(manifest.dir, "state.json");
    this.state = readJson<BatchState>(this.statePath) ?? { name: manifest.name, updatedAt: new Date().toISOString(), items: {} };
    for (const item of manifest.items) {
      this.state.items[item.id] ??= { id: item.id, task: resolve(item.task_dir), status: "pending", turns: 0, nudges: 0, retries: 0, inTurn: false };
    }
    this.save();
  }

  private save(): void {
    this.state.updatedAt = new Date().toISOString();
    writeJson(this.statePath, this.state);
  }

  private log(id: string, event: Record<string, unknown>): void {
    appendJsonl(join(this.manifest.dir, "events.jsonl"), { at: new Date().toISOString(), item: id, ...event });
  }

  async init(): Promise<void> {
    await this.host.plugin(plugin as never, {});
  }

  private active(): number {
    return Object.values(this.state.items).filter((item) => this.sessions.has(item.id)).length;
  }

  /** Start or resume items up to the concurrency limit. */
  async fill(): Promise<void> {
    const limit = this.manifest.concurrency ?? 2;
    for (const item of this.manifest.items) {
      if (this.stopped || this.active() >= limit) return;
      const state = this.state.items[item.id]!;
      if (this.sessions.has(item.id) || ["done", "blocked", "failed", "stalled", "needs-user"].includes(state.status)) continue;
      try {
        await this.open(item, state);
      } catch (error) {
        state.status = "failed";
        state.note = error instanceof Error ? error.message : String(error);
        this.log(item.id, { type: "open-failed", error: state.note });
        this.save();
      }
    }
  }

  private async open(item: BatchItem, state: ItemState): Promise<void> {
    const task = state.task;
    if (!existsSync(join(task, "task.json"))) {
      createTask({ dir: task, id: item.id, ...(item.question_id !== undefined && { question_id: item.question_id }), scope: item.scope, ...(item.goal !== undefined && { goal: item.goal }), ...(item.question_type !== undefined && { question_type: item.question_type }), materials: item.materials, ...(item.outline !== undefined && { outline: item.outline }), ...(item.requirements !== undefined && { requirements: item.requirements }), ...(item.blind !== undefined && { blind: item.blind }) }, { threshold: this.config.blindThreshold });
    }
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
    this.sessions.set(item.id, session);
    state.sessionId = session.id;
    state.startedAt ??= new Date().toISOString();
    this.log(item.id, { type: resume === undefined ? "started" : "resumed", session: session.id, account: state.account ?? "login" });
    if (resume === undefined) this.turn(item, state, launchMessage(item, task, this.config));
    else if (state.inTurn || ["running", "idle", "waiting-decision"].includes(state.status)) this.turn(item, state, RESUME_TEXT);
    else {
      state.status = "waiting-jobs";
      this.save();
    }
    // Notices from the watcher arrive as turns too; track them.
    session.on((event) => {
      if (event.type === "turn.start") {
        state.inTurn = true;
        state.status = "running";
        delete state.note; // a note explains a stop; a new turn ends it
        this.save();
      }
      if (event.type === "turn.end") void this.afterTurn(item, state, event.turn);
    });
  }

  /** Send one message (the session queues it behind a running turn). */
  private turn(item: BatchItem, state: ItemState, text: string): void {
    const session = this.sessions.get(item.id);
    if (session === undefined) return;
    state.inTurn = true;
    state.status = "running";
    this.save();
    this.log(item.id, { type: "send", text: text.slice(0, 400) });
    session.send(text).catch((error: unknown) => this.log(item.id, { type: "send-failed", error: String(error) }));
  }

  private async afterTurn(item: BatchItem, state: ItemState, turn: Turn): Promise<void> {
    state.turns++;
    state.inTurn = false;
    state.lastTurn = { at: new Date().toISOString(), status: turn.status, ...(turn.answer !== undefined && { answer: turn.answer.slice(-2000) }), ...(turn.error !== undefined && { error: turn.error }) };
    this.log(item.id, { type: "turn-end", status: turn.status, error: turn.error ?? null, answer: turn.answer?.slice(-600) ?? null });
    const session = this.sessions.get(item.id);
    if (session === undefined) return;
    const policy = { autoAccept: true, maxNudges: 3, maxRetries: 5, ...this.manifest.policy };
    if (turn.status === "failed") {
      if (isQuotaError(turn.error)) {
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
        setTimeout(() => this.turn(item, state, "[operator] 上一轮因服务错误中断。请继续当前步骤。"), wait * 1000);
        return;
      }
      state.status = "failed";
      state.note = turn.error;
      this.save();
      return;
    }
    if (session.status() === "running") return; // a queued message (e.g. a notice) is already being handled
    const task = taskFile(state.task);
    if (task.state === "done" || task.state === "blocked") {
      state.status = task.state;
      state.finishedAt = new Date().toISOString();
      this.save();
      this.log(item.id, { type: "finished", state: task.state });
      await this.close(item.id);
      await this.fill();
      return;
    }
    const decisions = openDecisions(state.task);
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
        appendJsonl(join(state.task, "decisions.jsonl"), { type: "answer", id: decision.id, at: new Date().toISOString(), choice: decision.recommendation, by: "operator (accept-recommendation policy)" });
        updateTask(state.task, { state: "authoring" });
        state.status = "running";
        this.save();
        this.turn(item, state, `[operator] 决定 ${String(decision.id)}：采用你推荐的方案 ${String(decision.recommendation)}（${option?.label ?? ""}）。若该方案需要操作员或运行环境先完成某项操作，收到完成通知之前不要重复会因此失败的步骤；其余按此继续。`);
        return;
      }
      state.status = "needs-user";
      this.save();
      return;
    }
    if (openJobs(this.config, state.task).length > 0) {
      state.status = "waiting-jobs";
      state.nudges = 0;
      this.save();
      return;
    }
    if (state.nudges < policy.maxNudges) {
      state.nudges++;
      state.status = "idle";
      this.save();
      this.turn(item, state, NUDGE);
      return;
    }
    state.status = "stalled";
    this.save();
  }

  /**
   * Follow the config file: when `controllerAccount` changes, each session
   * moves to the new account at its next turn boundary (closed and resumed on
   * it — the same conversation) and, if it had stopped for want of quota,
   * continues.
   */
  async followConfig(): Promise<void> {
    let next: QuestionConfig;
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
      if (["done", "blocked", "pending"].includes(state.status)) continue;
      const session = this.sessions.get(item.id);
      if (session !== undefined && session.status() === "running") continue; // at the turn's end
      const stopped = state.status === "needs-user" && (state.note ?? "").includes("out of quota");
      const from = state.account;
      if (state.account === "login" && state.sessionId !== undefined) {
        this.log(item.id, { type: "account-unchanged", reason: "a session started on the CLI's own login keeps it" });
        state.accountKey = key;
        continue;
      }
      await this.close(item.id);
      try {
        await this.open(item, state);
      } catch (error) {
        state.status = "failed";
        state.note = `could not resume on the new account: ${error instanceof Error ? error.message : String(error)}`;
        this.save();
        continue;
      }
      this.log(item.id, { type: "account-switched", from: from ?? "login", to: state.account ?? "login" });
      if (stopped) {
        state.retries = 0;
        this.turn(item, state, "[operator] 上一轮因模型账号额度用尽中断，现已换用另一个账号接着同一会话。请继续当前步骤。");
      }
    }
  }

  /** User replies dropped into `<dir>/inbox/` (by `tack-question batch reply`). */
  async inbox(): Promise<void> {
    const dir = join(this.manifest.dir, "inbox");
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).filter((file) => file.endsWith(".json")).sort()) {
      const path = join(dir, name);
      const message = JSON.parse(readFileSync(path, "utf8")) as { item: string; text: string; decision?: string };
      const item = this.manifest.items.find((candidate) => candidate.id === message.item);
      const state = item === undefined ? undefined : this.state.items[item.id];
      if (item === undefined || state === undefined) {
        rmSync(path);
        continue;
      }
      if (!this.sessions.has(item.id)) {
        if (["needs-user", "stalled", "failed"].includes(state.status)) {
          state.status = "pending";
          state.nudges = 0;
          state.retries = 0;
          await this.open(item, state).catch(() => undefined);
        }
        if (!this.sessions.has(item.id)) continue;
      }
      if (message.decision !== undefined) {
        appendJsonl(join(state.task, "decisions.jsonl"), { type: "answer", id: message.decision, at: new Date().toISOString(), choice: message.text, by: "user" });
        updateTask(state.task, { state: "authoring" });
      }
      rmSync(path);
      state.nudges = 0;
      this.turn(item, state, message.text);
    }
  }

  private async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    await session?.close().catch(() => undefined);
  }

  done(): boolean {
    return Object.values(this.state.items).every((item) => ["done", "blocked", "failed", "stalled", "needs-user"].includes(item.status) && !this.sessions.has(item.id));
  }

  async run(pollSeconds = 15): Promise<void> {
    await this.init();
    await this.fill();
    while (!this.stopped) {
      await new Promise((resolve) => setTimeout(resolve, pollSeconds * 1000));
      await this.followConfig().catch((error: unknown) => this.log("*", { type: "config-error", error: String(error) }));
      await this.inbox().catch((error: unknown) => this.log("*", { type: "inbox-error", error: String(error) }));
      await this.fill();
      if (this.done() && !existsSync(join(this.manifest.dir, "inbox"))) break;
      if (this.done() && readdirSync(join(this.manifest.dir, "inbox")).length === 0) break;
    }
    for (const id of [...this.sessions.keys()]) await this.close(id);
  }

  /** Stop without waiting for turns: harness processes end now; sessions resume on the next start. */
  async stop(): Promise<void> {
    this.stopped = true;
    await Promise.all([...this.sessions.values()].map((session) => session.close({ force: true }).catch(() => undefined)));
    this.sessions.clear();
  }
}

export function readState(dir: string): BatchState | undefined {
  return readJson<BatchState>(join(dir, "state.json"));
}
