/**
 * `attach.*`: owner-only Remote methods over the attach facade.
 * Browsers and other plugins call them through DSH's Gateway like any Remote;
 * CLIs such as `tack agent` call them over the Gateway's unary HTTP carrier.
 */
import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import type {
  AttachAnswerReceipt, AttachAnswerRequest, AttachCatalog, AttachInteractionAnswerRequest,
  AttachMessageReceipt, AttachMessageRequest, AttachPlanModeReceipt, AttachPlanModeRequest,
  AttachReadRequest, AttachRoute, AttachRouteReceipt, AttachRouteRequest, AttachSendRequest,
  AttachSessionRequest, AttachSessionState, AttachStartReceipt, AttachStartRequest,
  AttachStopReceipt, AttachWaitRequest, AttachDescription, AttachInvokeRequest, AttachInvokeResult, AttachJobs,
  AttachListRequest, AttachSessionList, AttachTools,
} from "./contract.js";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "attach/denied": Record<never, never>
    "attach/unavailable": Record<never, never>
    "attach/not-found": Record<never, never>
    "attach/conflict": Record<never, never>
    "attach/closed": Record<never, never>
    "attach/failed": Record<never, never>
  }
}

/** The facade the Remote methods call; `AttachService` implements it. */
export interface AttachPort {
  catalog(signal: AbortSignal): Promise<AttachCatalog>
  start(request: AttachStartRequest, signal: AbortSignal): Promise<AttachStartReceipt>
  state(sessionId: unknown, after: number, signal: AbortSignal): Promise<AttachSessionState>
  wait(sessionId: unknown, after: number, timeoutMs: number, signal: AbortSignal): Promise<AttachSessionState>
  message(sessionId: unknown, request: AttachMessageRequest, signal: AbortSignal): Promise<AttachMessageReceipt>
  setPlanMode(sessionId: unknown, active: boolean): Promise<AttachPlanModeReceipt>
  setRoute(sessionId: unknown, route: AttachRoute): AttachRouteReceipt
  answer(sessionId: unknown, interactionId: string, request: AttachAnswerRequest): Promise<AttachAnswerReceipt>
  stop(sessionId: unknown): AttachStopReceipt
  describe(): AttachDescription
  list(request: unknown, signal: AbortSignal): Promise<AttachSessionList>
  jobs(sessionId: unknown): Promise<AttachJobs>
  listTools(sessionId: unknown): Promise<AttachTools>
  invoke(sessionId: unknown, request: unknown, signal: AbortSignal): Promise<AttachInvokeResult>
}

const cursorOf = (value: unknown): number => {
  if (value === undefined) return -1;
  if (!Number.isSafeInteger(value) || (value as number) < -1) throw new RemoteError("gateway/bad-request", "after must be an integer cursor", {});
  return value as number;
};

export class AttachRemote extends TypertRemoteService {
  private installed: { service: AttachPort; lifetime: AbortController } | undefined;

  constructor(ctx: Context) {
    super(ctx, "attachRemote", { namespace: "attach" });
  }

  /** Serve `service` until the returned release runs; release aborts requests still waiting. */
  install(service: AttachPort): () => void {
    const installed = { service, lifetime: new AbortController() };
    this.installed = installed;
    return () => {
      if (this.installed === installed) this.installed = undefined;
      installed.lifetime.abort(new Error("Attach control is stopping"));
    };
  }

  @Remote
  async agentCatalog(signal: AbortSignal): Promise<AttachCatalog> {
    return this.operation(signal, (service, own) => service.catalog(own));
  }

  /** Start a task, optionally in plan mode, with interactions routed to the caller. */
  @Remote
  async startAgentTask(request: AttachStartRequest, signal: AbortSignal): Promise<AttachStartReceipt> {
    return this.operation(signal, (service, own) => service.start(request, own));
  }

  @Remote
  async readAgentSession(request: AttachReadRequest, signal: AbortSignal): Promise<AttachSessionState> {
    return this.operation(signal, (service, own) => service.state(request?.sessionId, cursorOf(request?.after), own));
  }

  /** Bounded long poll: returns on a pending interaction, a turn end after `after`, or the timeout. */
  @Remote
  async waitAgentSession(request: AttachWaitRequest, signal: AbortSignal): Promise<AttachSessionState> {
    const timeout = request?.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 60_000) throw new RemoteError("gateway/bad-request", "timeoutMs must be 0 to 60000", {});
    return this.operation(signal, (service, own) => service.wait(request?.sessionId, cursorOf(request?.after), timeout, own));
  }

  @Remote
  async sendAgentMessage(request: AttachSendRequest, signal: AbortSignal): Promise<AttachMessageReceipt> {
    const { sessionId, ...message } = request ?? {} as AttachSendRequest;
    return this.operation(signal, (service, own) => service.message(sessionId, message, own));
  }

  @Remote
  async setAgentPlanMode(request: AttachPlanModeRequest, signal: AbortSignal): Promise<AttachPlanModeReceipt> {
    if (typeof request?.active !== "boolean") throw new RemoteError("gateway/bad-request", "active must be a boolean", {});
    return this.operation(signal, (service) => service.setPlanMode(request.sessionId, request.active));
  }

  /** Hand a Session's questions, plan reviews and approvals to the caller (`agent`) or the browser (`browser`). */
  @Remote
  async routeAgentInteractions(request: AttachRouteRequest, signal: AbortSignal): Promise<AttachRouteReceipt> {
    if (request?.route !== "agent" && request?.route !== "browser") throw new RemoteError("gateway/bad-request", "route must be agent or browser", {});
    return this.operation(signal, async (service) => service.setRoute(request.sessionId, request.route));
  }

  @Remote
  async answerAgentInteraction(request: AttachInteractionAnswerRequest, signal: AbortSignal): Promise<AttachAnswerReceipt> {
    const { sessionId, interactionId, ...answer } = request ?? {} as AttachInteractionAnswerRequest;
    if (typeof interactionId !== "string" || !interactionId || interactionId.length > 256) throw new RemoteError("gateway/bad-request", "interactionId is required", {});
    return this.operation(signal, (service) => service.answer(sessionId, interactionId, answer));
  }

  @Remote
  async stopAgentSession(request: AttachSessionRequest, signal: AbortSignal): Promise<AttachStopReceipt> {
    return this.operation(signal, async (service) => service.stop(request?.sessionId));
  }

  /** Every method with its request's JSON Schema and the error codes. */
  @Remote
  async describeAgentApi(signal: AbortSignal): Promise<AttachDescription> {
    return this.operation(signal, async (service) => service.describe());
  }

  /** Sessions on this host, newest first, filtered by workspace, title or status. */
  @Remote
  async listAgentSessions(request: AttachListRequest, signal: AbortSignal): Promise<AttachSessionList> {
    return this.operation(signal, (service, own) => service.list(request, own));
  }

  @Remote
  async readAgentJobs(request: AttachSessionRequest, signal: AbortSignal): Promise<AttachJobs> {
    return this.operation(signal, (service) => service.jobs(request?.sessionId));
  }

  @Remote
  async listAgentTools(request: AttachSessionRequest, signal: AbortSignal): Promise<AttachTools> {
    return this.operation(signal, (service) => service.listTools(request?.sessionId));
  }

  /** Run one of the Session's tools as its agent, under the same policy and approvals as a model call. */
  @Remote
  async invokeAgentTool(request: AttachInvokeRequest, signal: AbortSignal): Promise<AttachInvokeResult> {
    const { sessionId, ...call } = request ?? {} as AttachInvokeRequest;
    return this.operation(signal, (service, own) => service.invoke(sessionId, call, own));
  }

  private requireOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== "owner")
      throw new RemoteError("attach/denied", "Only the Runtime owner controls Sessions", {});
  }

  private async operation<T>(signal: AbortSignal, run: (service: AttachPort, own: AbortSignal) => Promise<T>): Promise<T> {
    this.requireOwner();
    const current = this.installed;
    if (!current) throw new RemoteError("attach/unavailable", "Attach control is unavailable", {});
    const own = AbortSignal.any([signal, current.lifetime.signal]);
    try {
      own.throwIfAborted();
      return await run(current.service, own);
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      const message = error instanceof Error ? error.message : "Attach request failed";
      if (error instanceof Error && error.name === "ZodError")
        throw new RemoteError("gateway/bad-request", (error as unknown as { issues: { path: PropertyKey[]; message: string }[] }).issues
          .map((issue) => `${issue.path.map(String).join(".") || "request"}: ${issue.message}`).join("; "), {});
      if (signal.aborted) throw new RemoteError("gateway/cancelled", "Attach request was cancelled", {});
      if (current.lifetime.signal.aborted) throw new RemoteError("attach/closed", "Attach control is stopping", {});
      if (code === "bad-request") throw new RemoteError("gateway/bad-request", message, {});
      if (code === "not-found") throw new RemoteError("attach/not-found", message, {});
      if (code === "conflict") throw new RemoteError("attach/conflict", message, {});
      if (code === "unavailable") throw new RemoteError("attach/unavailable", message, {});
      // Not one of ours: the text may name paths or keys, so it stays in the host's log.
      this.ctx.logger?.warn(`attach: a request failed: ${error instanceof Error ? error.stack ?? message : String(error)}`);
      throw new RemoteError("attach/failed", "The host failed to do this; the log of `tack web` has the reason", {});
    }
  }
}
