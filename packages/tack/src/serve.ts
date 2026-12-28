/**
 * `tack mcp serve`: Tack as an MCP server over stdio, so another agent or
 * harness (Claude Code, Codex, any MCP client) drives Tack with tools:
 *
 * - `tack_*`: one tool per `attach.*` Remote method of the running `tack web`
 *   (sessions, tasks, plan mode, answers, jobs, a session's own tools). The
 *   connection is made at the first call: TACK_WEB_URL, the saved login, else
 *   the instance file of a running `tack web` of this home.
 * - `lab_plan_*`: the molab Plans of the workspace enclosing the server's
 *   directory, written by `@tack/lab` itself, so they work without `tack web`.
 *
 * The transport is MCP's stdio framing: one JSON-RPC 2.0 message per line.
 */
import { createInterface } from "node:readline";
import { describeApi } from "@tack/attach/describe";
import { directoryScope, PLAN_OPERATIONS, PlanError, runPlanOperation } from "@tack/lab";
import { AgentCommandError, agentExitCode, attachClient, type AgentDeps, EXIT, resultExitCode } from "./agent.js";

/** MCP tool name for each attach method. */
export const TOOL_NAMES: Readonly<Record<string, string>> = {
  describeAgentApi: "tack_describe",
  agentCatalog: "tack_catalog",
  listAgentSessions: "tack_sessions",
  startAgentTask: "tack_start",
  readAgentSession: "tack_read",
  waitAgentSession: "tack_wait",
  sendAgentMessage: "tack_send",
  setAgentPlanMode: "tack_plan_mode",
  routeAgentInteractions: "tack_route",
  answerAgentInteraction: "tack_answer",
  stopAgentSession: "tack_stop",
  readAgentJobs: "tack_jobs",
  listAgentTools: "tack_tools",
  invokeAgentTool: "tack_invoke",
};

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ServeOptions extends AgentDeps {
  url?: string;
  version: string;
  /** The directory whose molab workspace `lab_plan_*` use (default: process.cwd()). */
  cwd?: string;
}

const INSTRUCTIONS = [
  "Tack runs coding and research agents in sessions a person can also follow in the browser.",
  "Start a task with tack_start (it works in this server's directory unless workspace is given), then tack_wait until it needs an answer (status waiting) or its turn ends.",
  "Answer plan reviews, questions and tool approvals with tack_answer; tack_route hands them to the browser.",
  "tack_tools lists what a session's agent can do (molab, compute, Plans, …) and tack_invoke runs one of those tools directly.",
  "A molab Plan is created once with lab_plan_create and then grown with lab_plan_append (pass the revision lab_plan_read gave as base); it is never rewritten.",
].join(" ");

/** The tool list: attach methods, then the Plan operations. */
export function serveTools(): McpTool[] {
  const tools: McpTool[] = [];
  for (const method of describeApi().methods) {
    const name = TOOL_NAMES[method.name];
    if (name === undefined) continue;
    let schema = (method.request ?? { type: "object", properties: {}, additionalProperties: false }) as Record<string, unknown>;
    if (method.name === "startAgentTask") {
      // The task works in the server's directory unless a workspace is named.
      const required = (schema.required as string[] | undefined)?.filter((key) => key !== "workspace");
      schema = { ...schema, ...(required !== undefined && { required }) };
    }
    const { $schema: _drop, ...inputSchema } = schema;
    tools.push({ name, description: method.summary, inputSchema });
  }
  for (const operation of PLAN_OPERATIONS) tools.push({ name: operation.name, description: operation.description, inputSchema: { ...operation.input } });
  return tools;
}

type Result = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const ok = (value: unknown): Result => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  ...(typeof value === "object" && value !== null && !Array.isArray(value) ? { structuredContent: value as Record<string, unknown> } : { structuredContent: { result: value } }),
});
const failure = (code: string, message: string, exit: number, extra: Record<string, unknown> = {}): Result =>
  ({ content: [{ type: "text", text: JSON.stringify({ error: { code, message, exit, ...extra } }, null, 2) }], isError: true });

/** Handles the calls of one MCP session. */
export class TackMcpServer {
  private client: Awaited<ReturnType<typeof attachClient>> | undefined;
  private caller = "mcp-client";
  private readonly methods = new Map(Object.entries(TOOL_NAMES).map(([method, tool]) => [tool, method]));

  constructor(private readonly options: ServeOptions) {}

  /** One JSON-RPC request or notification; returns the response, or undefined for a notification. */
  async handle(message: { id?: string | number | null; method?: string; params?: Record<string, unknown> }): Promise<Record<string, unknown> | undefined> {
    const { id, method, params } = message;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const error = (code: number, text: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message: text } });
    if (typeof method !== "string") return error(-32600, "not a JSON-RPC request");
    if (id === undefined) return undefined; // notifications/initialized, cancelled, …
    switch (method) {
      case "initialize": {
        const info = (params?.clientInfo ?? {}) as { name?: unknown };
        if (typeof info.name === "string" && info.name.trim()) this.caller = info.name.trim();
        const protocolVersion = typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
        return reply({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "tack", version: this.options.version }, instructions: INSTRUCTIONS });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools: serveTools() });
      case "tools/call": {
        const name = params?.name, args = params?.arguments ?? {};
        if (typeof name !== "string") return error(-32602, "tools/call needs a tool name");
        if (typeof args !== "object" || args === null || Array.isArray(args)) return error(-32602, "tool arguments must be an object");
        return reply(await this.call(name, args as Record<string, unknown>));
      }
      default: return error(-32601, `method ${method} is not served`);
    }
  }

  /** Run one tool; failures are tool results with the same codes `tack agent` exits with. */
  async call(name: string, args: Record<string, unknown>): Promise<Result> {
    if (PLAN_OPERATIONS.some((operation) => operation.name === name)) {
      try {
        const scope = directoryScope(this.options.cwd ?? process.cwd(), this.caller);
        return ok(runPlanOperation(name, args, scope));
      } catch (error) {
        if (!(error instanceof PlanError)) return failure("failed", error instanceof Error ? error.message : String(error), EXIT.failed);
        const exit = error.code === "bad-request" ? EXIT.badRequest : error.code === "not-found" ? EXIT.notFound : EXIT.conflict;
        return failure(`lab/${error.code}`, error.message, exit, error.current === undefined ? {} : { current: error.current });
      }
    }
    const method = this.methods.get(name);
    if (method === undefined) return failure("unknown-tool", `no tool ${name}`, EXIT.badRequest);
    try {
      this.client ??= await attachClient(this.options, this.options.url);
      let body: Record<string, unknown> | undefined = args;
      if (method === "startAgentTask" && args.workspace === undefined) body = { ...args, workspace: this.options.cwd ?? process.cwd(), createWorkspace: true };
      if (method === "describeAgentApi" || method === "agentCatalog") body = undefined;
      const value = await this.client.call(method, body);
      // A tool that failed is a failed call here too; its own error stays in the result.
      return { ...ok(value), ...(method === "invokeAgentTool" && resultExitCode("invoke", value) !== EXIT.ok && { isError: true }) };
    } catch (error) {
      if (!(error instanceof AgentCommandError)) return failure("failed", error instanceof Error ? error.message : String(error), EXIT.failed);
      if (error.code === "agent/not-logged-in" || error.code === "agent/unavailable") this.client = undefined;
      const remote = (error.detail?.detail as { code?: string } | undefined)?.code;
      return failure(remote ?? error.code, error.message, agentExitCode(error));
    }
  }
}

/** Serve MCP on stdin/stdout until stdin closes. */
export async function serveMcp(options: ServeOptions, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const server = new TackMcpServer(options);
  const lines = createInterface({ input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`);
      continue;
    }
    // Calls run concurrently (a long tack_wait does not hold up the next request).
    const task = server.handle(message as never).then((response) => {
      if (response !== undefined) output.write(`${JSON.stringify(response)}\n`);
    }, (error: unknown) => {
      const id = (message as { id?: unknown }).id ?? null;
      output.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })}\n`);
    }).finally(() => pending.delete(task));
    pending.add(task);
  }
  await Promise.all(pending);
}
