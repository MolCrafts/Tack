/**
 * `tack mcp serve` and the agent-facing contract around it: the MCP tool list
 * (attach methods and Plan operations), calls over the Gateway carrier,
 * Plans written without `tack web`, login-free discovery of a running
 * `tack web` of this home, and the fixed exit codes of `tack agent`.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "@rstest/core";
import { openWorkspace } from "../../packages/lab/src/index.js";
import { AgentCommandError, agentExitCode, runAgentAction } from "../../packages/tack/src/agent.js";
import { parseTackArgs } from "../../packages/tack/src/cli.js";
import { serveMcp, serveTools, TackMcpServer, TOOL_NAMES } from "../../packages/tack/src/serve.js";

type Sent = { method: string; request: unknown };

/** A `tack web` that answers the Gateway carrier, and its launch link login. */
function fakeWeb(answer: (method: string, request: Record<string, unknown> | undefined) => unknown = () => ({ ok: true })) {
  const sent: Sent[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    if (new URL(url).searchParams.get("token") === "launch") return new Response(null, { status: 302, headers: { "set-cookie": "dsh_owner=signed; Path=/" } });
    expect((init?.headers as Record<string, string>).cookie).toBe("dsh_owner=signed");
    const body = JSON.parse(String(init!.body)) as { rpcId: string; method: string; payload: { args: { request?: Record<string, unknown> } } };
    const method = body.method.replace(/^attach\//u, "");
    sent.push({ method, request: body.payload.args.request });
    const value = answer(method, body.payload.args.request);
    if (value instanceof Error) return Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: false, error: { code: value.message, message: "refused" } } });
    return Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: true, value } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

/** A Tack home with the instance file a running `tack web` writes. */
function homeWithInstance(): string {
  const home = mkdtempSync(join(tmpdir(), "tack-serve-home-"));
  mkdirSync(join(home, "web", "instances"), { recursive: true });
  writeFileSync(join(home, "web", "instances", `${process.pid}.json`), JSON.stringify({ version: 1, pid: process.pid, origin: "http://127.0.0.1:9", launchUrl: "http://127.0.0.1:9/?token=launch", cwd: "/", startedAt: new Date().toISOString() }));
  // A file left by a process that is gone is ignored and removed.
  writeFileSync(join(home, "web", "instances", "999999999.json"), JSON.stringify({ version: 1, pid: 999999999, origin: "http://127.0.0.1:8", launchUrl: "http://127.0.0.1:8/?token=old", startedAt: "9999" }));
  return home;
}

describe("tack mcp serve", () => {
  it("lists one tool per attach method and the Plan operations, each with an object schema", () => {
    const tools = serveTools();
    expect(tools.map((tool) => tool.name)).toEqual([...Object.values(TOOL_NAMES).sort((a, b) => Object.values(TOOL_NAMES).indexOf(a) - Object.values(TOOL_NAMES).indexOf(b)), "lab_plan_list", "lab_plan_read", "lab_plan_create", "lab_plan_append"]);
    for (const tool of tools) expect(tool.inputSchema.type).toBe("object");
    const start = tools.find((tool) => tool.name === "tack_start")!;
    expect(start.inputSchema.required).toEqual(["prompt"]);
    expect(start.inputSchema).not.toHaveProperty("$schema");
  });

  it("answers initialize, tools/list and unknown methods over newline-delimited JSON-RPC", async () => {
    const input = new PassThrough(), output = new PassThrough();
    const done = serveMcp({ home: mkdtempSync(join(tmpdir(), "tack-serve-")), version: "0.9.0" }, input, output);
    const replies: Record<string, unknown>[] = [];
    output.on("data", (chunk: Buffer) => replies.push(...chunk.toString().trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)));
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code" } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "resources/list" })}\n`);
    input.write("not json\n");
    input.end();
    await done;
    const byId = new Map(replies.map((reply) => [reply.id, reply]));
    expect(byId.get(1)).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo: { name: "tack", version: "0.9.0" }, capabilities: { tools: {} } } });
    expect(((byId.get(2)!.result as { tools: unknown[] }).tools).length).toBe(18);
    expect(byId.get(3)).toMatchObject({ error: { code: -32601 } });
    expect(byId.get(null)).toMatchObject({ error: { code: -32700 } });
    expect(replies).toHaveLength(4);
  });

  it("writes Plans in the molab workspace of its directory without tack web, as the MCP client", async () => {
    const root = mkdtempSync(join(tmpdir(), "tack-serve-ws-"));
    const project = openWorkspace(root).project("polymer");
    const server = new TackMcpServer({ home: mkdtempSync(join(tmpdir(), "tack-serve-")), version: "0", cwd: project.dir });
    await server.handle({ id: 1, method: "initialize", params: { clientInfo: { name: "codex" } } });
    const created = await server.call("lab_plan_create", { name: "Tg", body: "# Tg", sources: ["molab:project/p"] });
    expect(created.structuredContent).toMatchObject({ path: "projects/polymer/knowledges/tg.md", createdBy: "codex", segments: 1 });
    const stale = (created.structuredContent as { revision: string }).revision;
    await server.call("lab_plan_append", { name: "Tg", title: "Phase II", body: "more", base: stale });
    const refused = await server.call("lab_plan_append", { name: "Tg", title: "Phase II again", body: "more", base: stale });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0]!.text)).toMatchObject({ error: { code: "lab/conflict", exit: 6, current: { segments: 2 } } });
  });

  it("calls attach on the running tack web it discovers, defaulting a task's workspace to its directory", async () => {
    const home = homeWithInstance();
    const web = fakeWeb((method) => (method === "readAgentSession" ? new Error("attach/not-found") : { version: 1, sessionId: "session-1" }));
    const server = new TackMcpServer({ home, version: "0", cwd: "/work/repo", fetch: web.fetch });
    const started = await server.call("tack_start", { prompt: "add tests", planMode: true });
    expect(started.isError).toBeUndefined();
    expect(web.sent[0]).toEqual({ method: "startAgentTask", request: { prompt: "add tests", planMode: true, workspace: "/work/repo", createWorkspace: true } });
    await server.call("tack_invoke", { sessionId: "session-1", tool: "compute_status", arguments: {} });
    expect(web.sent[1]).toEqual({ method: "invokeAgentTool", request: { sessionId: "session-1", tool: "compute_status", arguments: {} } });
    await server.call("tack_catalog", {});
    expect(web.sent[2]).toEqual({ method: "agentCatalog", request: undefined });
    const missing = await server.call("tack_read", { sessionId: "session-x" });
    expect(JSON.parse(missing.content[0]!.text)).toMatchObject({ error: { code: "attach/not-found", exit: 4 } });
    expect(JSON.parse((await server.call("tack_bogus", {})).content[0]!.text)).toMatchObject({ error: { code: "unknown-tool", exit: 2 } });
  });

  it("reports a missing tack web as unavailable (exit 5) without throwing", async () => {
    const server = new TackMcpServer({ home: mkdtempSync(join(tmpdir(), "tack-serve-")), version: "0", fetch: (async () => { throw new Error("unreachable"); }) as never });
    expect(JSON.parse((await server.call("tack_sessions", {})).content[0]!.text)).toMatchObject({ error: { code: "agent/not-logged-in", exit: 5 } });
  });
});

describe("tack agent API 2", () => {
  it("parses the new actions", () => {
    expect(parseTackArgs(["agent", "sessions", "--workspace", "ws-1", "--query", "tg", "--waiting", "--limit", "10"]))
      .toEqual({ mode: "agent", action: "sessions", query: { workspace: "ws-1", query: "tg", status: "waiting", limit: 10 } });
    expect(parseTackArgs(["agent", "invoke", "s", "lab_plan_read", '{"name":"p"}'])).toEqual({ mode: "agent", action: "invoke", sessionId: "s", tool: "lab_plan_read", arguments: '{"name":"p"}' });
    expect(parseTackArgs(["agent", "jobs", "s"])).toEqual({ mode: "agent", action: "jobs", sessionId: "s" });
    expect(parseTackArgs(["agent", "schema"])).toEqual({ mode: "agent", action: "schema" });
    expect(parseTackArgs(["mcp", "serve", "--url", "http://127.0.0.1:1"])).toEqual({ mode: "serve", url: "http://127.0.0.1:1" });
    expect(() => parseTackArgs(["agent", "sessions", "--limit", "x"])).toThrow();
  });

  it("logs in through the instance file of a running tack web and maps actions onto attach", async () => {
    const home = homeWithInstance();
    const web = fakeWeb();
    await runAgentAction({ mode: "agent", action: "sessions", query: { query: "tg" } }, { home, fetch: web.fetch });
    await runAgentAction({ mode: "agent", action: "tools", sessionId: "s" }, { home, fetch: web.fetch });
    await runAgentAction({ mode: "agent", action: "invoke", sessionId: "s", tool: "lab_plan_read", arguments: '{"name":"p"}' }, { home, fetch: web.fetch });
    expect(web.sent).toEqual([
      { method: "listAgentSessions", request: { query: "tg" } },
      { method: "listAgentTools", request: { sessionId: "s" } },
      { method: "invokeAgentTool", request: { sessionId: "s", tool: "lab_plan_read", arguments: { name: "p" } } },
    ]);
    await expect(runAgentAction({ mode: "agent", action: "invoke", sessionId: "s", tool: "t", arguments: "[1]" }, { home, fetch: web.fetch }))
      .rejects.toMatchObject({ code: "agent/arguments-invalid" });
  });

  it("exits with a fixed code per failure", () => {
    const remote = (code: string) => new AgentCommandError("agent/request-failed", "x", { detail: { code } });
    expect(agentExitCode(remote("gateway/bad-request"))).toBe(2);
    expect(agentExitCode(remote("attach/not-found"))).toBe(4);
    expect(agentExitCode(remote("attach/unavailable"))).toBe(5);
    expect(agentExitCode(remote("attach/conflict"))).toBe(6);
    expect(agentExitCode(new AgentCommandError("agent/not-logged-in", "x"))).toBe(5);
    expect(agentExitCode(new AgentCommandError("agent/arguments-invalid", "x"))).toBe(2);
    expect(agentExitCode(new AgentCommandError("agent/request-failed", "x", { status: 500 }))).toBe(1);
  });
});
