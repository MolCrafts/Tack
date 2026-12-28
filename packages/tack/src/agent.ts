/**
 * `tack run --attach` and `tack agent`: drive a running `tack web` from a
 * coding agent or a terminal.
 *
 * Every action calls one `attach.*` Remote method over the DSH Gateway's
 * unary HTTP carrier (`POST /api/<namespace>/<method>`, the channel the
 * browser uses) with the owner cookie that `tack agent login` obtained from
 * the web app's launch link, or that the instance file of a running `tack
 * web` of this home provides (`discoverWeb`). `tack agent` prints JSON; `tack
 * run --attach` prints the answer like a local run (or JSON with `--json`).
 * A result exits with `resultExitCode`; failures print
 * `{ "error": { "code", "message", ... } }` and exit with `agentExitCode`.
 */
import { randomUUID } from "node:crypto";
import { type AuthState, CommandError, discoverWeb, login, originOf, readAuth } from "@tack/devkit";

export type AgentAction =
  | { action: "login"; launchUrl: string }
  | { action: "catalog" }
  | { action: "run"; prompt: string; sessionId?: string; wait?: number; json: boolean; body: Record<string, unknown> }
  | { action: "status"; sessionId: string; after?: number }
  | { action: "wait"; sessionId: string; after?: number; timeout: number }
  | { action: "send"; sessionId: string; text: string; delivery: "queue" | "steer"; wait?: number }
  | { action: "answer"; sessionId: string; interactionId: string; body: Record<string, unknown> }
  | { action: "plan"; sessionId: string; active: boolean }
  | { action: "route"; sessionId: string; route: "agent" | "browser" }
  | { action: "stop"; sessionId: string }
  | { action: "schema" }
  | { action: "sessions"; query: Record<string, unknown> }
  | { action: "jobs"; sessionId: string }
  | { action: "tools"; sessionId: string }
  | { action: "invoke"; sessionId: string; tool: string; arguments: string };

export type AgentInvocation = { mode: "agent"; url?: string } & AgentAction;

/** A usage or transport failure with a stable code. */
export class AgentCommandError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: Record<string, unknown>) {
    super(message);
    this.name = "AgentCommandError";
  }
}

/**
 * Exit codes every `tack agent` action (and `tack run --attach`) keeps:
 * 0 done, 1 any other failure (also a turn or a tool that failed), 2 bad
 * request, 3 waiting for an answer, still running or not started, 4 not found,
 * 5 no `tack web` / not logged in / not served, 6 conflict.
 */
export const EXIT = { ok: 0, failed: 1, badRequest: 2, waiting: 3, notFound: 4, unavailable: 5, conflict: 6 } as const;

/** The state of a Session as `attach.*` sends it; `outcome` is missing from a `tack web` older than it. */
interface SessionState {
  status: string;
  cursor: number;
  outcome?: string | null;
  truncated?: boolean;
  entries: { kind: string; text?: string }[];
  interactions: { id: string; kind: string; intent?: string | null; toolName?: string; questions?: { question: string; detail?: string; options?: { label: string }[] }[] }[];
}

/** Whether what the caller waited for is over: an answer is needed, or a turn ended and nothing runs. */
const settled = (state: SessionState): boolean => state.status === "waiting" || (state.status === "idle" && state.outcome !== null);

/** The exit code of a result. Only the actions that wait for a turn report on it; reading a Session that runs is done once it is read. */
export function resultExitCode(action: AgentAction["action"], result: unknown): number {
  if (action === "invoke") return (result as { isError?: boolean }).isError === true ? EXIT.failed : EXIT.ok;
  const state = action === "wait" ? result as SessionState : action === "run" || action === "send" ? (result as { state?: SessionState }).state : undefined;
  if (state === undefined) return EXIT.ok;
  if (state.status !== "idle" || !settled(state)) return EXIT.waiting;
  return (state.outcome ?? "completed") === "completed" ? EXIT.ok : EXIT.failed;
}

/** The exit code of a failure, from its own code or the runtime's. */
export function agentExitCode(error: AgentCommandError): number {
  const remote = (error.detail?.detail as { code?: unknown } | undefined)?.code;
  const code = typeof remote === "string" ? remote : error.code;
  if (code === "gateway/bad-request" || /-invalid$|^agent\/(attach-|usage$|login-token-missing$)/u.test(code)) return EXIT.badRequest;
  if (code === "attach/not-found") return EXIT.notFound;
  if (code === "attach/conflict") return EXIT.conflict;
  if (["attach/unavailable", "attach/denied", "attach/closed", "agent/unavailable", "agent/not-logged-in", "agent/login-failed"].includes(code)) return EXIT.unavailable;
  return EXIT.failed;
}

/** The Remote namespace `@tack/attach` serves. */
export const ATTACH_NAMESPACE = "attach";

/** Seconds for `--wait`/`--timeout`: 0 to 120. */
export function parseSeconds(value: string): number {
  if (!/^\d+$/u.test(value) || Number(value) > 120) throw new AgentCommandError("agent/timeout-invalid", "wait for 0 to 120 seconds");
  return Number(value);
}

/** `tack run --attach --wait`: any whole number of seconds. */
export function parseWait(value: string): number {
  if (!/^\d+$/u.test(value)) throw new AgentCommandError("agent/timeout-invalid", "--wait takes whole seconds");
  return Number(value);
}

export function parseRoute(value: string): "agent" | "browser" {
  if (value !== "agent" && value !== "browser") throw new AgentCommandError("agent/route-invalid", "route is agent or browser");
  return value;
}

/** `provider/model[@effort]`. */
export function parseModel(value: string): { provider: string; model: string; reasoningEffort?: string } {
  const match = /^([^/@\s]+)\/([^@\s]+)(?:@(\S+))?$/u.exec(value);
  if (!match) throw new AgentCommandError("agent/model-invalid", "--model takes provider/model or provider/model@effort");
  return { provider: match[1]!, model: match[2]!, ...(match[3] ? { reasoningEffort: match[3] } : {}) };
}

/** Build the answer body from exactly one of the answer forms. */
export function answerBody(options: { option?: string[]; custom?: string; allow?: boolean; reject?: boolean; answers?: string }): Record<string, unknown> {
  const forms = [options.allow, options.reject, options.answers !== undefined, !!options.option?.length || options.custom !== undefined].filter(Boolean);
  if (forms.length !== 1) throw new AgentCommandError("agent/answer-invalid", "answer with exactly one of --option/--custom, --answers, --allow or --reject");
  if (options.allow || options.reject) return { decision: options.allow ? "allow" : "reject" };
  if (options.answers !== undefined) {
    try { return { answers: JSON.parse(options.answers) as unknown }; }
    catch { throw new AgentCommandError("agent/answer-invalid", "--answers must be a JSON array"); }
  }
  return { selected: options.option ?? [], ...(options.custom === undefined ? {} : { custom: options.custom }) };
}

const AUTH_CODES = { "url-invalid": "agent/url-invalid", "token-missing": "agent/login-token-missing", "login-refused": "agent/login-failed" } as const;

/** The shared web client's failures under `tack agent`'s own codes. */
function asAgentError(error: unknown): unknown {
  return error instanceof CommandError ? new AgentCommandError(error.code === undefined ? "agent/failed" : AUTH_CODES[error.code], error.message) : error;
}

/** The saved logins and the origin the caller named. */
function saved(home: string, url: string | undefined): { state: AuthState; explicit: string | undefined } {
  try {
    return { state: readAuth(home), explicit: url ? originOf(url) : undefined };
  } catch (error) {
    throw asAgentError(error);
  }
}

async function readStdin(input: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

export interface AgentDeps {
  home: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  input?: AsyncIterable<Buffer | string>;
  cwd?: string;
}

/** A caller of `attach.*` on the `tack web` at `url` (default: TACK_WEB_URL, the saved login, else a running one of this home). */
export async function attachClient(deps: AgentDeps, url?: string): Promise<{ origin: () => string; call: (method: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>> }> {
  const env = deps.env ?? process.env, request = deps.fetch ?? globalThis.fetch;
  const { state, explicit } = saved(deps.home, url || env.TACK_WEB_URL);
  let origin = explicit ?? state.default;
  let cookie = origin === undefined ? undefined : state.origins[origin]?.cookie;
  // A running `tack web` of this home leaves an owner-only instance file: log in with it instead of a pasted link.
  const rediscover = async (): Promise<boolean> => {
    const found = await discoverWeb(deps.home, request, explicit);
    if (found === undefined || (found.origin === origin && found.cookie === cookie)) return false;
    origin = found.origin;
    cookie = found.cookie;
    return true;
  };
  if ((origin === undefined || cookie === undefined) && !(await rediscover()))
    throw new AgentCommandError("agent/not-logged-in", "no running `tack web` of this home was found; start one (`tack web`), or run `tack agent login <launch link>`");

  const call = async (method: string, body?: Record<string, unknown>, retried = false): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await post(method, body);
    } catch (error) {
      // The saved login names a `tack web` that is gone; another may be running.
      if (!retried && await rediscover()) return call(method, body, true);
      throw new AgentCommandError("agent/unavailable", `no \`tack web\` answers at ${origin}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 401 && !retried && await rediscover()) return call(method, body, true);
    return read(response);
  };
  const post = (method: string, body?: Record<string, unknown>) =>
    request(`${origin}/api/${ATTACH_NAMESPACE}/${method}`, {
      method: "POST", redirect: "manual",
      headers: { cookie: cookie!, accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: `${ATTACH_NAMESPACE}/${method}`, payload: { args: body === undefined ? {} : { request: body } } }),
    });
  const read = async (response: Response): Promise<Record<string, unknown>> => {
    let envelope: { type?: string; result?: { ok?: boolean; value?: unknown; error?: { code?: string; message?: string } } } | undefined;
    try { envelope = await response.json() as typeof envelope; } catch { envelope = undefined; }
    if (response.status === 401) throw new AgentCommandError("agent/not-logged-in", "the login expired; run `tack agent login <launch link>` again");
    if (envelope?.type !== "server-response") {
      if (response.status === 404) throw new AgentCommandError("agent/unavailable", "this `tack web` profile does not serve attach.* (it needs @tack/attach), or it is still starting", { status: 404 });
      throw new AgentCommandError("agent/request-failed", `unexpected HTTP ${response.status}`, { status: response.status });
    }
    if (!envelope.result?.ok) {
      const { code, message } = envelope.result?.error ?? {};
      throw new AgentCommandError("agent/request-failed", message ?? "the runtime refused the request", { detail: { code, message } });
    }
    return envelope.result.value as Record<string, unknown>;
  };
  return { origin: () => origin!, call };
}

/** A command line `tack agent` or `tack run --attach` does not take, as the JSON error an agent reads; commander has already told a person on stderr. */
export function usageFailure(argv: readonly string[], message: string): { stdout: string; exitCode: number } | undefined {
  const agent = argv[0] === "agent";
  if (!agent && !(argv[0] === "run" && argv.includes("--attach"))) return undefined;
  const error = { code: "agent/usage", message: message.replace(/^error: /u, "") };
  return { stdout: agent || argv.includes("--json") ? JSON.stringify({ error }, null, 2) + "\n" : "", exitCode: EXIT.badRequest };
}

/** Run one agent action; returns the JSON value to print. */
export async function runAgentAction(invocation: AgentInvocation, deps: AgentDeps): Promise<unknown> {
  if (invocation.action === "login") {
    try {
      const { origin } = await login(deps.home, deps.fetch ?? globalThis.fetch, invocation.launchUrl);
      return { version: 1, origin, loggedIn: true };
    } catch (error) {
      if (error instanceof CommandError) throw asAgentError(error);
      throw new AgentCommandError("agent/unavailable", `no \`tack web\` answers at that link: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const { call } = await attachClient(deps, invocation.url);
  const text = async (value: string) => value === "-" ? (await readStdin(deps.input ?? process.stdin)).trim() : value;
  // The runtime sends a long log in parts; the last part carries the newest status, and any part may hold the last turn's end.
  const whole = async (sessionId: string, first: Record<string, unknown>): Promise<Record<string, unknown>> => {
    let state = first;
    while (state.truncated === true) {
      const next = await call("readAgentSession", { sessionId, after: state.cursor });
      state = { ...next, outcome: next.outcome ?? state.outcome, entries: [...state.entries as unknown[], ...next.entries as unknown[]] };
    }
    return state;
  };
  // Each Remote wait is bounded by the runtime; loop until the Session needs input, finishes, or the budget ends.
  // Without a budget, a turn that has not started after a whole Remote wait is not going to.
  const wait = async (sessionId: string, seconds: number | undefined, after?: number) => {
    const deadline = seconds === undefined ? Number.POSITIVE_INFINITY : Date.now() + seconds * 1000;
    for (;;) {
      const timeoutMs = Math.max(0, Math.min(60_000, deadline - Date.now()));
      const current = await call("waitAgentSession", { sessionId, timeoutMs, ...(after === undefined ? {} : { after }) });
      if (settled(current as unknown as SessionState) || Date.now() >= deadline || (seconds === undefined && current.status === "idle")) return whole(sessionId, current);
    }
  };
  switch (invocation.action) {
    case "catalog": return call("agentCatalog");
    case "run": {
      const prompt = await text(invocation.prompt);
      if (!prompt) throw new AgentCommandError("agent/task-invalid", "the task read from stdin is empty");
      if (invocation.sessionId !== undefined) {
        const sessionId = invocation.sessionId;
        if (invocation.body.route !== undefined) await call("routeAgentInteractions", { sessionId, route: invocation.body.route });
        if (invocation.body.planMode) await call("setAgentPlanMode", { sessionId, active: true });
        const before = await call("readAgentSession", { sessionId, after: Number.MAX_SAFE_INTEGER });
        const receipt = await call("sendAgentMessage", { sessionId, text: prompt, delivery: "queue" });
        return { ...receipt, state: await wait(sessionId, invocation.wait, before.cursor as number) };
      }
      // Like a local run, the task works in the current directory unless told otherwise.
      const workspace = invocation.body.workspace === undefined ? { workspace: deps.cwd ?? process.cwd(), createWorkspace: true } : {};
      const receipt = await call("startAgentTask", { ...invocation.body, ...workspace, prompt });
      return { ...receipt, state: await wait(String(receipt.sessionId), invocation.wait) };
    }
    case "status": return whole(invocation.sessionId, await call("readAgentSession", { sessionId: invocation.sessionId, ...(invocation.after === undefined ? {} : { after: invocation.after }) }));
    case "wait": return wait(invocation.sessionId, invocation.timeout, invocation.after);
    case "send": {
      const before = await call("readAgentSession", { sessionId: invocation.sessionId, after: Number.MAX_SAFE_INTEGER });
      const receipt = await call("sendAgentMessage", { sessionId: invocation.sessionId, text: await text(invocation.text), delivery: invocation.delivery });
      return invocation.wait === undefined ? receipt : { ...receipt, state: await wait(invocation.sessionId, invocation.wait, before.cursor as number) };
    }
    case "answer": return call("answerAgentInteraction", { sessionId: invocation.sessionId, interactionId: invocation.interactionId, ...invocation.body });
    case "plan": return call("setAgentPlanMode", { sessionId: invocation.sessionId, active: invocation.active });
    case "route": return call("routeAgentInteractions", { sessionId: invocation.sessionId, route: invocation.route });
    case "stop": return call("stopAgentSession", { sessionId: invocation.sessionId });
    case "schema": return call("describeAgentApi");
    case "sessions": return call("listAgentSessions", invocation.query);
    case "jobs": return call("readAgentJobs", { sessionId: invocation.sessionId });
    case "tools": return call("listAgentTools", { sessionId: invocation.sessionId });
    case "invoke": {
      const raw = await text(invocation.arguments);
      let args: unknown;
      try { args = raw === "" ? {} : JSON.parse(raw); } catch { throw new AgentCommandError("agent/arguments-invalid", "tool arguments must be a JSON object"); }
      if (typeof args !== "object" || args === null || Array.isArray(args)) throw new AgentCommandError("agent/arguments-invalid", "tool arguments must be a JSON object");
      return call("invokeAgentTool", { sessionId: invocation.sessionId, tool: invocation.tool, arguments: args });
    }
  }
}

/** What `tack run --attach` prints, and its exit code (`resultExitCode`). */
export function attachRunOutput(result: unknown, json: boolean): { stdout: string; stderr: string; exitCode: number } {
  const { sessionId, state } = result as { sessionId: string; state: SessionState };
  const exitCode = resultExitCode("run", result);
  if (json) return { stdout: JSON.stringify(result, null, 2) + "\n", stderr: "", exitCode };
  if (state.status === "idle" && settled(state)) {
    const answer = state.entries.filter((entry) => entry.kind === "assistant").at(-1)?.text ?? "";
    return { stdout: answer ? `${answer}\n` : "", stderr: exitCode === EXIT.ok ? "" : `tack: the turn of session ${sessionId} did not complete: ${state.outcome}\n`, exitCode };
  }
  if (state.status !== "waiting") {
    return { stdout: "", stderr: `tack: session ${sessionId} ${state.status === "running" ? "is still running" : "has not started this task"}; follow it with: tack agent wait ${sessionId} --after ${state.cursor}\n`, exitCode };
  }
  let stdout = "", stderr = `tack: session ${sessionId} is waiting for an answer\n`;
  for (const interaction of state.interactions) {
    const command = `tack agent answer ${sessionId} ${interaction.id}`;
    if (interaction.kind === "approval") {
      stderr += `  tool approval (${interaction.toolName ?? "tool"}): ${command} --allow | --reject\n`;
      continue;
    }
    for (const question of interaction.questions ?? []) {
      if (interaction.intent === "plan-review" && question.detail) stdout += `${question.detail}\n`;
      const labels = (question.options ?? []).map((option) => JSON.stringify(option.label)).join(" | ");
      stderr += `  ${interaction.intent === "plan-review" ? "plan review" : "question"}: ${question.question}\n    ${command} --option ${labels || "<label>"}  (or --custom <text>)\n`;
    }
  }
  return { stdout, stderr, exitCode };
}
