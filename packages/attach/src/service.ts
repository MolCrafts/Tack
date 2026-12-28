import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type {
  AttachAnswerRequest, AttachCatalog, AttachDescription, AttachEntry, AttachJson, AttachInteraction, AttachInvokeResult, AttachJobs, AttachMessageRequest,
  AttachRoute, AttachSessionList, AttachSessionState, AttachSessionSummary, AttachStartReceipt, AttachStartRequest, AttachTools,
} from "./contract.js";
import { describeApi } from "./describe.js";
import { AttachError, type AttachInteractions, type QuestionAnswer, questionView, validateAnswer } from "./interactions.js";

const text = (max: number) => z.string().min(1).max(max).regex(/^[^\p{Cc}]+$/u);
const route = z.enum(["agent", "browser"]);
export const startSchema = z.object({
  sessionId: z.string().regex(/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u).optional(), requestId: z.uuid().optional(),
  workspace: z.string().min(1).max(4096), createWorkspace: z.boolean().optional(),
  prompt: z.string().min(1).max(200_000).refine((value) => !!value.trim()), title: z.string().min(1).max(500).optional(),
  mode: text(240).optional(), planMode: z.boolean().optional(), permissionPreset: text(256).optional(),
  model: z.object({ provider: text(256), model: text(512), reasoningEffort: text(128).optional() }).strict().optional(),
  route: route.optional(),
}).strict();
export const messageSchema = z.object({ text: z.string().min(1).max(200_000).refine((value) => !!value.trim()), delivery: z.enum(["queue", "steer"]).optional() }).strict();
export const answerSchema = z.object({
  answers: z.array(z.object({ id: z.string().min(1).max(256), selected: z.array(z.string().max(1000)).max(64), custom: z.string().max(20_000).optional() }).strict()).max(32).optional(),
  selected: z.array(z.string().max(1000)).max(64).optional(), custom: z.string().max(20_000).optional(),
  decision: z.enum(["allow", "reject"]).optional(),
}).strict();

export const listSchema = z.object({
  workspace: z.string().min(1).max(4096).optional(), query: z.string().max(500).optional(), status: z.enum(["waiting", "live"]).optional(),
  includeSubagents: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional(),
}).strict();
export const invokeSchema = z.object({ tool: text(256), arguments: z.record(z.string(), z.unknown()).optional() }).strict();

// An answer is what the caller asked for, so only one beyond reason is cut.
const MAX_ENTRIES = 200, MAX_ANSWER = 200_000, MAX_TEXT = 8_000, MAX_TOOL_TEXT = 2_000;
type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : undefined;
const field = (value: unknown, ...path: string[]): unknown => path.reduce<unknown>((current, key) => record(current)?.[key], value);
const clip = (value: string, max: number) => value.length > max ? value.slice(0, max) + `… [${value.length - max} more characters]` : value;
const blocks = (content: unknown, type: string) => Array.isArray(content)
  ? content.filter((block) => field(block, "type") === type && typeof field(block, "text") === "string").map((block) => field(block, "text") as string).join("\n") : "";
const sessionIdOf = (value: unknown): string => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,256}$/u.test(value)) throw new AttachError("bad-request", "Invalid Session id");
  return value;
};

/** Convert native Session events into the small transcript an agent reads. */
export function condense(events: readonly { seq: number; type: string; data: unknown }[], after: number): AttachEntry[] {
  const entries: AttachEntry[] = [];
  for (const event of events) {
    if (event.seq <= after) continue;
    const data = event.data;
    if (event.type === "user/message" && ["user", "user-question-reply"].includes(field(data, "source", "kind") as string)) {
      const value = blocks(field(data, "content"), "text");
      if (value) entries.push({ seq: event.seq, kind: "user", text: clip(value, MAX_TEXT) });
    } else if (event.type === "assistant/message") {
      const content = field(data, "message", "content"), thinking = blocks(content, "reasoning"), value = blocks(content, "text");
      if (thinking) entries.push({ seq: event.seq, kind: "thinking", text: clip(thinking, MAX_TOOL_TEXT) });
      if (value) entries.push({ seq: event.seq, kind: "assistant", text: clip(value, MAX_ANSWER) });
    } else if (event.type === "tool/call") {
      entries.push({ seq: event.seq, kind: "tool-call", callId: String(field(data, "callId")), name: String(field(data, "name")), input: clip(String(field(data, "arguments") ?? ""), MAX_TOOL_TEXT) });
    } else if (event.type === "tool/result") {
      const message = field(data, "message");
      entries.push({ seq: event.seq, kind: "tool-result", callId: String(field(message, "toolCallId")), isError: field(message, "isError") === true,
        output: clip(blocks(field(message, "content"), "text") || String(field(data, "error", "reason") ?? ""), MAX_TOOL_TEXT) });
    } else if (event.type === "turn/end") {
      entries.push({ seq: event.seq, kind: "turn-end", reason: String(field(data, "reason", "kind") ?? "unknown") });
    } else if (event.type === "plan/mode") {
      entries.push({ seq: event.seq, kind: "plan-mode", active: field(data, "active") === true });
    }
  }
  return entries;
}

/** The first entries, never cut inside one event: a message with its thinking is two entries with one cursor. */
function firstPage(entries: readonly AttachEntry[]): readonly AttachEntry[] {
  let end = Math.min(MAX_ENTRIES, entries.length);
  while (end < entries.length && entries[end]!.seq === entries[end - 1]!.seq) end++;
  return entries.slice(0, end);
}

interface Agent { readonly id: string; readonly session: unknown; readonly ctx: unknown }
interface Workspace { readonly id: string; readonly title: string; readonly path: string }
interface SessionHeader { readonly id: string; readonly createdAt: number; readonly cwd?: string; readonly parentSession?: string; readonly origin?: string }
interface JobView { readonly id: string; readonly owner?: string; readonly kind: string; readonly label: string; readonly status: string; readonly progress?: string; readonly detail?: string; readonly startedAt: number; readonly finishedAt?: number }
type ToolRegistry = {
  schemas(scope?: unknown): readonly { name: string; description: string; parameters: { [key: string]: AttachJson } }[]
  execute(exec: { callId: string; name: string; arguments: unknown; agent: unknown; signal: AbortSignal }): Promise<{ isError: boolean; value?: AttachJson; meta?: AttachJson; content: readonly unknown[]; error?: { code?: unknown; message?: unknown } }>
}
interface Observation extends Disposable { readonly events: readonly { seq: number; type: string; data: unknown }[]; readonly cursor: number; readonly projections?: { readonly values: unknown } }
interface Preset { readonly id: string; readonly name?: string; readonly description?: string; readonly order?: number; readonly broken?: string }
type Question = Parameters<typeof validateAnswer>[0][number];

/** The native services this facade calls, read structurally so no DSH package becomes a dependency. */
export interface AttachContext {
  readonly agentPresets: {
    list(): Promise<readonly Preset[]>; resolve(id?: string): Promise<Preset>
    serviceFor(agent: { ctx: unknown }, name: string): unknown
  }
  readonly workspaceRegistry: { get(id: string): Workspace | undefined; list(): readonly Workspace[]; create(path: string): Promise<Workspace>; archiveSession(id: string): Promise<unknown> }
  readonly sessionQuery: {
    observeSession(id: string, options: { signal?: AbortSignal; projectionMode: "all" }): Promise<Observation>
    listSessions(signal?: AbortSignal): Promise<readonly { header: SessionHeader; live: boolean }[]>
    readTitleSnapshots(ids: readonly string[], signal?: AbortSignal): Promise<readonly { sessionId: string; status: string; value?: { title?: { title?: unknown } } }[]>
  }
  readonly sessionController: {
    create(request: { sessionId?: string; workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: string }>
    resolveAgent(id: string): Promise<{ agent: Agent } | { error: unknown }>
    selectModel(request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }): Promise<unknown>
    rename(request: { sessionId: string; title: string }): Promise<unknown>
    prompt(request: { sessionId: string; requestId: string; mode: "queue" | "steer"; content: readonly { type: "text"; text: string }[] }, signal: AbortSignal): Promise<{ accepted: boolean }>
    cancel(request: { sessionId: string }): unknown
  }
  readonly agents: { get(id: string): unknown }

  waterfall(name: "workspace/session-activity", request: { sessionId: string }, next: () => Promise<unknown>): Promise<unknown>
  get(name: string, required: false): unknown
}

type PermissionService = { catalog(): { options: readonly { value: string; name: string; description?: string }[] }; resolve(name: string): unknown; set(session: unknown, name: string): void };
type LlmService = { resolveCallConfig(config: { provider: string; model: string; reasoningEffort?: string }): Promise<unknown>; listProviders(): readonly { id: string; name?: string }[]; listModels(provider: string): Promise<readonly { id: string; name?: string }[]> };
type DefaultModel = { currentSelection(): { provider: string; model: string; reasoningEffort?: string } };
type PlanMode = { set(agent: unknown, active: boolean): string };
type UserQuestions = { answer(agent: unknown, callId: string, answer: QuestionAnswer): boolean };
type ContinuedQuestion = { callId: string; questions: Question[]; state: "open" | "continued" };

/**
 * Agent-facing facade over native Session commands. The native Agent stays the
 * only execution owner; this class only prepares requests, reads the log, and
 * answers interactions on behalf of the caller.
 */
export class AttachService {
  constructor(private readonly ctx: AttachContext, readonly interactions: AttachInteractions) {}

  async catalog(signal: AbortSignal): Promise<AttachCatalog> {
    const ctx = this.ctx, presets = await ctx.agentPresets.list();
    signal.throwIfAborted();
    const fallback = await ctx.agentPresets.resolve().catch(() => undefined);
    const models: { provider: string; providerName: string; model: string; name: string }[] = [];
    const llm = ctx.get("llm", false) as LlmService | undefined;
    for (const provider of llm?.listProviders() ?? []) {
      const listed = await llm!.listModels(provider.id).catch(() => []);
      signal.throwIfAborted();
      for (const model of listed) models.push({ provider: provider.id, providerName: provider.name ?? provider.id, model: model.id, name: model.name ?? model.id });
    }
    const selection = (ctx.get("agentDefaultModel", false) as DefaultModel | undefined)?.currentSelection();
    const permissions = ctx.get("permissionPresets", false) as PermissionService | undefined;
    return { version: 1,
      workspaces: ctx.workspaceRegistry.list().map((row) => ({ id: row.id, title: row.title, path: row.path })),
      modes: [...presets].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((preset) => ({ id: preset.id, name: preset.name ?? preset.id,
        ...(preset.description === undefined ? {} : { description: preset.description }), default: preset.id === fallback?.id, available: !preset.broken })),
      permissionPresets: (permissions?.catalog().options ?? []).map(({ value, name, description }) => ({ id: value, name, ...(description === undefined ? {} : { description }) })),
      models,
      defaultModel: selection ? { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }) } : null };
  }

  private async workspace(value: string, create: boolean): Promise<Workspace> {
    const registry = this.ctx.workspaceRegistry, known = registry.get(value);
    if (known) return known;
    if (!isAbsolute(value)) throw new AttachError("not-found", "Unknown workspace id; pass an id from the catalog or an absolute directory");
    const path = await realpath(value).catch(() => { throw new AttachError("not-found", "The workspace directory does not exist"); });
    const found = registry.list().find((row) => row.path === path);
    if (found) return found;
    if (!create) throw new AttachError("not-found", "The directory is not a registered workspace; pass createWorkspace to register it");
    return registry.create(path);
  }

  /** Whether a Session already accepted this request, holds other input, is blank, or does not exist. */
  private async prior(sessionId: string, requestId: string, signal: AbortSignal): Promise<"accepted" | "used" | "blank" | "none"> {
    let cut: Observation;
    try { cut = await this.ctx.sessionQuery.observeSession(sessionId, { signal, projectionMode: "all" }); }
    catch (error) { if (field(error, "code") === "SESSION_QUERY_SESSION_NOT_FOUND") return "none"; throw error; }
    using observation = cut;
    const inbox = field(observation.projections?.values, "inbox");
    const queued = [...(field(inbox, "next-turn") as unknown[] ?? []), ...(field(inbox, "next-step") as unknown[] ?? [])];
    const ours = (message: unknown) => field(message, "source", "kind") === "user" && field(message, "source", "rpcId") === requestId;
    // The inbox splice is logged with the prompt, so it also covers the moment a turn has taken the
    // prompt out of the inbox but not yet logged it as a user message.
    const spliced = (event: { type: string; data: unknown }) => event.type === "agent/inbox/spliced" && ((field(event.data, "inserted") ?? []) as unknown[]).some(ours);
    if (queued.some(ours) || observation.events.some((event) => spliced(event) || event.type === "user/message" && ours(event.data))) return "accepted";
    return queued.length || observation.events.some((event) => event.type === "turn/start" || event.type === "user/message") ? "used" : "blank";
  }

  /** Refuse a model or permission preset the host does not have before a Session exists for it. */
  private async checkChoices({ model, permissionPreset }: Pick<AttachStartRequest, "model" | "permissionPreset">): Promise<void> {
    const refuse = (what: string, error?: unknown) => new AttachError("bad-request", `${what}${error instanceof Error ? `: ${error.message}` : ""}; the catalog lists what this host has`, { cause: error });
    if (model) {
      const llm = this.ctx.get("llm", false) as LlmService | undefined;
      if (!llm) throw new AttachError("unavailable", "Native model routes are unavailable");
      const named = `model ${model.provider}/${model.model}`;
      const listed = llm.listProviders().some((row) => row.id === model.provider) && (await llm.listModels(model.provider).catch((error: unknown) => { throw refuse(named, error); })).some((row) => row.id === model.model);
      if (!listed) throw refuse(`${named} is not available`);
      await llm.resolveCallConfig(model).catch((error: unknown) => { throw refuse(named, error); });
    }
    if (permissionPreset !== undefined) {
      const permissions = this.ctx.get("permissionPresets", false) as PermissionService | undefined;
      if (!permissions) throw new AttachError("unavailable", "Native permission presets are unavailable");
      try { permissions.resolve(permissionPreset); } catch (error) { throw refuse(`permission preset ${permissionPreset}`, error); }
    }
  }

  /** Put away a Session made for a start that failed, unless its prompt got in after all. The first failure is what the caller hears. */
  private async discard(sessionId: string, requestId: string): Promise<void> {
    try {
      if (await this.prior(sessionId, requestId, new AbortController().signal) === "blank") await this.ctx.workspaceRegistry.archiveSession(sessionId);
    } catch { /* The blank Session stays in the list; the caller still gets the reason of the start. */ }
  }

  async start(input: AttachStartRequest, signal: AbortSignal): Promise<AttachStartReceipt> {
    const request = startSchema.parse(input);
    if ((request.sessionId === undefined) !== (request.requestId === undefined))
      throw new AttachError("bad-request", "Send sessionId and requestId together, or neither");
    const workspace = await this.workspace(request.workspace, request.createWorkspace === true);
    signal.throwIfAborted();
    const preset = await this.ctx.agentPresets.resolve(request.mode).catch((error: unknown) => {
      if (request.mode === undefined) throw error;
      throw new AttachError("bad-request", `mode ${request.mode} is not one of this host; the catalog lists them`, { cause: error });
    });
    if (preset.broken) throw new AttachError("unavailable", `Mode ${preset.id} is unavailable`);
    await this.checkChoices(request);
    const sessionId = request.sessionId ?? "session-" + randomUUID(), requestId = request.requestId ?? randomUUID(), routeTo = request.route ?? "agent";
    const receipt: AttachStartReceipt = { version: 1, sessionId, workspaceId: workspace.id, mode: preset.id, planMode: request.planMode === true, route: routeTo };
    if (request.sessionId !== undefined) {
      const prior = await this.prior(sessionId, requestId, signal);
      if (prior === "accepted") return receipt;
      if (prior === "used") throw new AttachError("conflict", "This Session already holds other input");
    }
    const title = request.title ?? (request.prompt.trim().split("\n")[0]!.slice(0, 80) || "Agent task");
    // Route first: a plan review or approval may arrive before the prompt call returns.
    this.interactions.setRoute(sessionId, routeTo);
    try {
      const created = await this.ctx.sessionController.create({ sessionId, workspaceId: workspace.id, agentPreset: preset.id });
      if (created.sessionId !== sessionId) throw new AttachError("conflict", "Native creation returned another Session identity");
      const agent = await this.agent(sessionId);
      if (request.model) await this.ctx.sessionController.selectModel({ sessionId, ...request.model });
      if (request.permissionPreset !== undefined) {
        const permissions = this.ctx.get("permissionPresets", false) as PermissionService | undefined;
        if (!permissions) throw new AttachError("unavailable", "Native permission presets are unavailable");
        permissions.resolve(request.permissionPreset);
        permissions.set(agent.session, request.permissionPreset);
      }
      if (request.planMode) {
        // Plan mode is composed inside the preset group, so it is read through the registry.
        const plan = this.ctx.agentPresets.serviceFor(agent, "planMode") as PlanMode | undefined;
        if (!plan) throw new AttachError("unavailable", "The selected mode does not compose plan mode");
        plan.set(agent, true);
      }
      await this.ctx.sessionController.rename({ sessionId, title });
      signal.throwIfAborted();
      const result = await this.ctx.sessionController.prompt({ sessionId, requestId, mode: "queue", content: [{ type: "text", text: request.prompt }] }, signal);
      if (!result.accepted) throw new AttachError("conflict", "The Session did not accept the prompt");
    } catch (error) {
      if (request.sessionId === undefined) {
        this.interactions.setRoute(sessionId, "browser");
        await this.discard(sessionId, requestId);
      }
      throw error;
    }
    return receipt;
  }

  private async agent(sessionId: string): Promise<Agent> {
    const found = await this.ctx.sessionController.resolveAgent(sessionId);
    if ("error" in found) throw new AttachError("not-found", "The Session cannot be resumed", { cause: found.error });
    return found.agent;
  }

  async state(raw: unknown, after: number, signal: AbortSignal): Promise<AttachSessionState> {
    const id = sessionIdOf(raw);
    let cut: Observation;
    try { cut = await this.ctx.sessionQuery.observeSession(id, { signal, projectionMode: "all" }); }
    catch (error) {
      if (field(error, "code") === "SESSION_QUERY_SESSION_NOT_FOUND") throw new AttachError("not-found", "No Session has this id");
      throw error;
    }
    using observation = cut;
    const values = observation.projections?.values;
    const continued = ((field(values, "userQuestions", "active") ?? []) as ContinuedQuestion[]).filter((item) => item.state === "continued")
      .map((item) => questionView("continued-" + item.callId, "continued", item.questions));
    const interactions: AttachInteraction[] = [...this.interactions.list(id), ...continued];
    const activity = await this.ctx.waterfall("workspace/session-activity", { sessionId: id }, () => Promise.resolve([]));
    const running = Array.isArray(activity) && activity.some((family) => field(family, "kind") === "turn");
    const all = condense(observation.events, after), entries = firstPage(all), truncated = entries.length < all.length;
    const ended = all.findLast((entry) => entry.kind === "turn-end");
    const plan = record(field(values, "plan")), title = field(values, "title"), mode = field(values, "agentPreset");
    return { version: 1, sessionId: id, title: typeof title === "string" ? title : null, mode: typeof mode === "string" ? mode : null,
      status: interactions.length ? "waiting" : running ? "running" : "idle",
      planMode: plan ? { active: plan.active === true, pending: plan.pending === true } : null,
      route: this.interactions.route(id), interactions, outcome: ended?.kind === "turn-end" ? ended.reason : null, entries, truncated,
      cursor: truncated ? entries.at(-1)!.seq : observation.cursor };
  }

  /**
   * Long-poll until an interaction needs an answer, or a turn ended after
   * `after` and the Session is idle, or the timeout passes. A just-queued
   * prompt is idle before its turn starts, so idleness alone is not an end.
   */
  async wait(raw: unknown, after: number, timeoutMs: number, signal: AbortSignal): Promise<AttachSessionState> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.state(raw, after, signal);
      const ended = state.status === "idle" && state.outcome !== null;
      if (state.status === "waiting" || ended || Date.now() >= deadline) return state;
      await this.interactions.changedSince(AbortSignal.any([signal, AbortSignal.timeout(Math.min(1_000, Math.max(1, deadline - Date.now())))]));
      signal.throwIfAborted();
    }
  }

  async message(raw: unknown, input: AttachMessageRequest, signal: AbortSignal) {
    const id = sessionIdOf(raw), request = messageSchema.parse(input);
    await this.agent(id);
    signal.throwIfAborted();
    const result = await this.ctx.sessionController.prompt({ sessionId: id, requestId: randomUUID(), mode: request.delivery ?? "queue", content: [{ type: "text", text: request.text }] }, signal);
    if (!result.accepted) throw new AttachError("conflict", "The Session did not accept the message");
    return { version: 1 as const, sessionId: id, accepted: true as const };
  }

  async setPlanMode(raw: unknown, active: boolean) {
    const id = sessionIdOf(raw), agent = await this.agent(id);
    const plan = this.ctx.agentPresets.serviceFor(agent, "planMode") as PlanMode | undefined;
    if (!plan) throw new AttachError("unavailable", "This Session mode has no plan mode");
    return { version: 1 as const, sessionId: id, active, outcome: plan.set(agent, active) };
  }

  setRoute(raw: unknown, routeTo: AttachRoute) {
    const id = sessionIdOf(raw);
    this.interactions.setRoute(id, routeTo);
    return { version: 1 as const, sessionId: id, route: routeTo };
  }

  async answer(raw: unknown, interactionId: string, input: AttachAnswerRequest) {
    const id = sessionIdOf(raw), request = answerSchema.parse(input);
    const held = this.interactions.find(id, interactionId);
    if (held?.kind === "approval") {
      if (!request.decision || request.answers || request.selected || request.custom !== undefined)
        throw new AttachError("bad-request", "Approvals take only decision: allow or reject");
      this.interactions.decideApproval(id, interactionId, request.decision);
      return { version: 1 as const, sessionId: id, interactionId, answered: true as const };
    }
    if (request.decision) throw new AttachError("bad-request", "Questions take answers or selected/custom, not decision");
    const batch = (questions: readonly { id: string }[]): QuestionAnswer => {
      if (request.answers) return { answers: request.answers.map((item) => ({ id: item.id, selected: [...item.selected], ...(item.custom === undefined ? {} : { custom: item.custom }) })) };
      if (questions.length !== 1) throw new AttachError("bad-request", "This interaction has several questions; send answers for each");
      return { answers: [{ id: questions[0]!.id, selected: [...request.selected ?? []], ...(request.custom === undefined ? {} : { custom: request.custom }) }] };
    };
    if (held?.kind === "question") {
      this.interactions.answerQuestion(id, interactionId, batch(held.questions));
      return { version: 1 as const, sessionId: id, interactionId, answered: true as const };
    }
    if (!interactionId.startsWith("continued-")) throw new AttachError("not-found", "No pending interaction has this id");
    const callId = interactionId.slice("continued-".length), agent = await this.agent(id);
    let questions: Question[] | undefined;
    {
      using cut = await this.ctx.sessionQuery.observeSession(id, { projectionMode: "all" });
      questions = ((field(cut.projections?.values, "userQuestions", "active") ?? []) as ContinuedQuestion[])
        .find((item) => item.callId === callId && item.state === "continued")?.questions;
    }
    if (!questions) throw new AttachError("not-found", "No continued question has this id");
    const service = this.ctx.get("userQuestions", false) as UserQuestions | undefined;
    if (!service) throw new AttachError("unavailable", "Native user questions are unavailable");
    if (!service.answer(agent, callId, validateAnswer(questions, batch(questions))))
      throw new AttachError("conflict", "The question is no longer waiting for an answer");
    return { version: 1 as const, sessionId: id, interactionId, answered: true as const };
  }

  stop(raw: unknown) {
    const id = sessionIdOf(raw);
    if (!this.ctx.agents.get(id)) return { version: 1 as const, sessionId: id, stopped: false };
    this.ctx.sessionController.cancel({ sessionId: id });
    return { version: 1 as const, sessionId: id, stopped: true };
  }

  describe(): AttachDescription {
    return describeApi();
  }

  /** Sessions on this host, newest first, with the registered workspace each works in. */
  async list(input: unknown, signal: AbortSignal): Promise<AttachSessionList> {
    const request = listSchema.parse(input ?? {});
    const workspaces = this.ctx.workspaceRegistry.list();
    const within = (cwd: string | undefined, dir: string) => cwd !== undefined && (cwd === dir || cwd.startsWith(dir.endsWith("/") ? dir : dir + "/"));
    const home = (cwd: string | undefined) => workspaces.filter((row) => within(cwd, row.path)).sort((a, b) => b.path.length - a.path.length)[0];
    let scope: string | undefined;
    if (request.workspace !== undefined) scope = (await this.workspace(request.workspace, false)).path;
    const records = (await this.ctx.sessionQuery.listSessions(signal))
      .filter(({ header }) => (request.includeSubagents === true || header.origin !== "subagent") && (scope === undefined || within(header.cwd, scope)))
      .filter(({ header, live }) => request.status === undefined || (request.status === "live" ? live : this.interactions.list(header.id).length > 0))
      .sort((a, b) => b.header.createdAt - a.header.createdAt);
    const titles = new Map<string, string>();
    const titleOf = async (ids: readonly string[]) => {
      for (const row of await this.ctx.sessionQuery.readTitleSnapshots(ids, signal).catch(() => [])) {
        const title = field(row, "value", "title", "title");
        if (typeof title === "string") titles.set(row.sessionId, title);
      }
    };
    const query = request.query?.trim().toLowerCase();
    let matched = records;
    if (query) {
      await titleOf(records.map(({ header }) => header.id));
      matched = records.filter(({ header }) => (titles.get(header.id) ?? "").toLowerCase().includes(query));
    }
    const offset = request.offset ?? 0, limit = request.limit ?? 50, page = matched.slice(offset, offset + limit);
    if (!query) await titleOf(page.map(({ header }) => header.id));
    const sessions: AttachSessionSummary[] = page.map(({ header, live }) => ({
      sessionId: header.id, title: titles.get(header.id) ?? null, createdAt: new Date(header.createdAt).toISOString(),
      cwd: header.cwd ?? null, workspaceId: home(header.cwd)?.id ?? null, live,
      parentSession: header.parentSession ?? null, subagent: header.origin === "subagent",
      route: this.interactions.route(header.id), waiting: this.interactions.list(header.id).length,
    }));
    return { version: 1, sessions, total: matched.length, nextOffset: offset + limit < matched.length ? offset + limit : null };
  }

  /** The background jobs a Session owns (shell commands, compute, autodev, research, …). */
  async jobs(raw: unknown): Promise<AttachJobs> {
    const id = sessionIdOf(raw);
    const registry = this.ctx.get("jobs", false) as { list(caller?: string): readonly JobView[] } | undefined;
    if (!registry) throw new AttachError("unavailable", "Native jobs are unavailable");
    const jobs = registry.list(id).filter((job) => job.owner === id).map((job) => ({
      id: job.id, kind: job.kind, label: job.label, status: job.status,
      ...(job.progress === undefined ? {} : { progress: job.progress }), ...(job.detail === undefined ? {} : { detail: job.detail }),
      startedAt: new Date(job.startedAt).toISOString(), ...(job.finishedAt === undefined ? {} : { finishedAt: new Date(job.finishedAt).toISOString() }),
    }));
    return { version: 1, sessionId: id, jobs };
  }

  private tools(): ToolRegistry {
    const tools = this.ctx.get("tools", false) as ToolRegistry | undefined;
    if (!tools) throw new AttachError("unavailable", "Native tools are unavailable");
    return tools;
  }

  /** The tools the Session's agent sees, with their argument schemas. */
  async listTools(raw: unknown): Promise<AttachTools> {
    const id = sessionIdOf(raw), agent = await this.agent(id);
    const tools = this.tools().schemas(agent).map(({ name, description, parameters }) => ({ name, description, parameters }));
    return { version: 1, sessionId: id, tools };
  }

  /**
   * Run one of the Session's tools directly, as its agent, through the same
   * policy, guards and approvals as a model call. Nothing is added to the
   * conversation; what the tool itself records (jobs, files) is recorded.
   */
  async invoke(raw: unknown, input: unknown, signal: AbortSignal): Promise<AttachInvokeResult> {
    const id = sessionIdOf(raw), request = invokeSchema.parse(input), agent = await this.agent(id);
    const registry = this.tools();
    if (!registry.schemas(agent).some((tool) => tool.name === request.tool)) throw new AttachError("not-found", `The Session's agent has no tool ${request.tool}`);
    const result = await registry.execute({ callId: "attach-" + randomUUID(), name: request.tool, arguments: request.arguments ?? {}, agent, signal });
    const text = blocks(result.content, "text");
    const value = result.isError ? result.meta : result.value ?? result.meta;
    return { version: 1, sessionId: id, tool: request.tool, isError: result.isError, text,
      ...(value === undefined ? {} : { value }),
      ...(result.isError ? { error: { code: String(result.error?.code ?? "TOOL_ERROR"), message: String(result.error?.message ?? text) } } : {}) };
  }
}
