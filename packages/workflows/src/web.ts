/**
 * The Workflows panel's API, on DSH Connection's authenticated owner routes.
 * GET lists the catalog seen from a session's working directory and every
 * run on the board; POST starts a saved workflow under that session's agent
 * (the same path `workflow_run` takes) or cancels a run started here. A run
 * started without a session (`tack workflow run` from a terminal) first opens
 * a new native session in the given workspace, so every run belongs to a
 * conversation the browser lists and follows.
 */
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { listWorkflows } from "./catalog.js";
import { describeWorkflow, providers, sessionCwd, type Workflows, type WorkflowsConfig } from "./host.js";

export interface WorkflowsWebContext {
  inject(names: string[], callback: (ctx: { connection: { fetch: { register(route: {
    path: string;
    methods: ("GET" | "POST")[];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
  }): () => Promise<void> } }; effect(execute: () => () => Promise<void>, label?: string): void }) => void): unknown;
}

interface SessionController {
  resolveAgent(sessionId: string): Promise<{ agent: Agent } | { error: unknown }>;
  create(request: { sessionId: string; workspaceId: string; agentPreset: string }): Promise<{ sessionId: string }>;
  rename(request: { sessionId: string; title: string }): Promise<unknown>;
}

interface WorkspaceRegistry {
  list(): readonly { id: string; path: string }[];
  create(path: string): Promise<{ id: string; path: string }>;
}

interface AgentPresets {
  resolve(id?: string): Promise<{ id: string; broken?: unknown }>;
}

export interface WebDeps {
  workflows: Workflows;
  config: WorkflowsConfig;
  get(name: string): unknown;
}

const HEADERS = { "Cache-Control": "no-store" };

function controllerOf(deps: WebDeps): SessionController {
  const controller = deps.get("sessionController") as SessionController | undefined;
  if (controller === undefined) throw Object.assign(new Error("starting a workflow from the browser needs the web composition (tack web)"), { status: 503 });
  return controller;
}

async function agentOf(deps: WebDeps, sessionId: string): Promise<Agent> {
  const controller = controllerOf(deps);
  const resolved = await controller.resolveAgent(sessionId);
  if ("error" in resolved) throw Object.assign(new Error(`session ${sessionId} cannot be opened: ${String(resolved.error)}`), { status: 404 });
  return resolved.agent;
}

/** A new native session in `workspace` (an absolute directory, registered when it is not yet a workspace), titled `title`. */
export async function openSession(deps: WebDeps, workspace: string, title: string): Promise<{ sessionId: string; agent: Agent }> {
  const controller = controllerOf(deps);
  const registry = deps.get("workspaceRegistry") as WorkspaceRegistry | undefined;
  const presets = deps.get("agentPresets") as AgentPresets | undefined;
  if (registry === undefined || presets === undefined) throw Object.assign(new Error("this tack web cannot open sessions (no workspace registry or agent presets)"), { status: 503 });
  if (!isAbsolute(workspace)) throw Object.assign(new Error("workspace must be an absolute directory"), { status: 400 });
  const path = await realpath(workspace).catch(() => {
    throw Object.assign(new Error(`workspace directory does not exist: ${workspace}`), { status: 404 });
  });
  const found = registry.list().find((row) => row.path === path) ?? await registry.create(path);
  const preset = await presets.resolve();
  if (preset.broken) throw Object.assign(new Error(`the default mode ${preset.id} is unavailable`), { status: 503 });
  const sessionId = `session-${randomUUID()}`;
  await controller.create({ sessionId, workspaceId: found.id, agentPreset: preset.id });
  await controller.rename({ sessionId, title });
  return { sessionId, agent: await agentOf(deps, sessionId) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function workflowsRequest(deps: WebDeps, request: Request): Promise<Response> {
  const board = deps.workflows.board;
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const sessionId = url.searchParams.get("session");
      const runId = url.searchParams.get("run");
      if (runId !== null) {
        const run = board.get(runId);
        if (run === undefined) return Response.json({ error: "This run is not on the board (Tack restarted, or it was pruned)." }, { status: 404, headers: HEADERS });
        return Response.json({ run: { ...run, cancellable: board.canCancel(run.id) } }, { headers: HEADERS });
      }
      const cwd = sessionId === null || sessionId === "" ? undefined : sessionCwd(deps.get, await agentOf(deps, sessionId));
      const runs = board.list().map((run) => ({ ...run, lines: run.lines.slice(-3), cancellable: board.canCancel(run.id) }));
      return Response.json({
        cwd: cwd ?? null,
        provider: deps.config.provider,
        providers: providers(deps.get),
        workflows: cwd === undefined ? [] : listWorkflows(cwd).map(describeWorkflow),
        runs,
        checkedAt: new Date().toISOString(),
      }, { headers: HEADERS });
    }
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers: HEADERS });
    const body: unknown = await request.json();
    if (!isRecord(body)) return Response.json({ error: "Expected a JSON object." }, { status: 400, headers: HEADERS });
    if (body.action === "cancel") {
      if (typeof body.run !== "string" || !board.cancel(body.run)) return Response.json({ error: "Only a live run started from a saved workflow can be cancelled here." }, { status: 409, headers: HEADERS });
      return Response.json({ cancelled: body.run }, { headers: HEADERS });
    }
    if (body.action !== "run") return Response.json({ error: "action must be run or cancel" }, { status: 400, headers: HEADERS });
    const hasSession = typeof body.session === "string" && body.session !== "";
    const hasWorkspace = typeof body.workspace === "string" && body.workspace !== "";
    if (hasSession === hasWorkspace) return Response.json({ error: "Pick a conversation first (session), or name a workspace directory to open a new one in: the run belongs to its session." }, { status: 400, headers: HEADERS });
    if (typeof body.name !== "string" || body.name === "") return Response.json({ error: "name is required" }, { status: 400, headers: HEADERS });
    if (body.args !== undefined && !isRecord(body.args)) return Response.json({ error: "args must be a JSON object" }, { status: 400, headers: HEADERS });
    if (body.title !== undefined && typeof body.title !== "string") return Response.json({ error: "title must be a string" }, { status: 400, headers: HEADERS });
    const { sessionId, agent } = hasSession
      ? { sessionId: body.session as string, agent: await agentOf(deps, body.session as string) }
      : await openSession(deps, body.workspace as string, (body.title as string | undefined)?.trim() || `Workflow: ${body.name}`);
    const started = deps.workflows.run({
      name: body.name,
      ...(body.args !== undefined && { args: body.args }),
      ...(typeof body.provider === "string" && body.provider !== "" && { provider: body.provider }),
      parent: agent,
    });
    // The board owns the result; the response returns as soon as the run exists.
    started.result.catch(() => undefined);
    return Response.json({ runId: started.runId, jobId: started.jobId ?? null, provider: started.provider, sessionId, workflow: { name: started.workflow.name, path: started.workflow.path } }, { headers: HEADERS });
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : error instanceof SyntaxError ? 400 : 422;
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status, headers: HEADERS });
  }
}

export function mountWorkflowsWeb(ctx: WorkflowsWebContext, deps: WebDeps): void {
  ctx.inject(["connection"], (web) => {
    web.effect(() => web.connection.fetch.register({
      path: "/api/tack/workflows",
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: (request) => workflowsRequest(deps, request),
    }), "tack-workflows: browser API");
  });
}
