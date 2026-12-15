/**
 * The Autodev panel's API, on DSH Connection's authenticated owner routes
 * (`/api/tack/autodev`). GET describes the loop and lists autodev runs on
 * the board (one run with `?run=`); POST starts a run or cancels one.
 *
 * Every run belongs to a session. The panel starts one in the open
 * conversation (`session`); `tack autodev run` names a workspace directory
 * instead, and a new titled session is opened there (@tack/devkit), so the
 * browser lists it and its conversation receives the return value.
 */
import { findWorkspaceRoot, readRunView } from "@tack/lab";
import { runProgress } from "./progress.js";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { agentOf, openSession } from "@tack/devkit";
import { BUNDLED_DIR, findAutodev } from "./catalog.js";
import { describeWorkflow, providers, type Workflows, type WorkflowsConfig } from "./host.js";

export const AUTODEV_API = "/api/tack/autodev";

export interface AutodevWebContext {
  inject(names: string[], callback: (ctx: { connection: { fetch: { register(route: {
    path: string;
    methods: ("GET" | "POST")[];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
  }): () => Promise<void> } }; effect(execute: () => () => Promise<void>, label?: string): void }) => void): unknown;
}

export interface WebDeps {
  workflows: Workflows;
  config: WorkflowsConfig;
  get(name: string): unknown;
}

const HEADERS = { "Cache-Control": "no-store" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function autodevRequest(deps: WebDeps, request: Request): Promise<Response> {
  const board = deps.workflows.board;
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const runId = url.searchParams.get("run");
      if (runId !== null) {
        const run = board.get(runId);
        if (run === undefined || run.saved === undefined) return Response.json({ error: "This autodev run is not on the board (Tack restarted, or it was pruned)." }, { status: 404, headers: HEADERS });
        const root = run.journalLocation?.root ?? findWorkspaceRoot(run.saved.cwd);
        const journal = root && await readRunView(root, "autodev", run.name, {
          workflowRun: run.id, execution: run.journalLocation?.execution,
        }).catch(() => undefined);
        return Response.json({ run: { ...run, journal, progress: runProgress(run), cancellable: board.canCancel(run.id) } }, { headers: HEADERS });
      }
      // Only runs this plugin started: the board also sees scripts the model runs with DSH's own `workflow` tool.
      const sessionId = url.searchParams.get("session");
      const runs = board.list().filter((run) => run.saved !== undefined && (sessionId === null || run.saved.sessionId === sessionId)).map((run) => ({ ...run, lines: run.lines.slice(-3), progress: runProgress(run), cancellable: board.canCancel(run.id) }));
      return Response.json({
        autodev: describeWorkflow(findAutodev(BUNDLED_DIR)),
        provider: deps.config.provider,
        providers: providers(deps.get),
        runs,
        checkedAt: new Date().toISOString(),
      }, { headers: HEADERS });
    }
    if (request.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405, headers: HEADERS });
    const body: unknown = await request.json();
    if (!isRecord(body)) return Response.json({ error: "Expected a JSON object." }, { status: 400, headers: HEADERS });
    if (body.action === "cancel") {
      if (typeof body.run !== "string" || !board.cancel(body.run)) return Response.json({ error: "Only a live autodev run can be cancelled here." }, { status: 409, headers: HEADERS });
      return Response.json({ cancelled: body.run }, { headers: HEADERS });
    }
    if (body.action !== "run") return Response.json({ error: "action must be run or cancel" }, { status: 400, headers: HEADERS });
    const hasSession = typeof body.session === "string" && body.session !== "";
    const hasWorkspace = typeof body.workspace === "string" && body.workspace !== "";
    if (hasSession === hasWorkspace) return Response.json({ error: "Pick a conversation first (session), or name a workspace directory to open a new one in: the run belongs to its session." }, { status: 400, headers: HEADERS });
    if (body.args !== undefined && !isRecord(body.args)) return Response.json({ error: "args must be a JSON object" }, { status: 400, headers: HEADERS });
    if (body.title !== undefined && typeof body.title !== "string") return Response.json({ error: "title must be a string" }, { status: 400, headers: HEADERS });
    const get = (service: string) => deps.get(service);
    const { sessionId, agent } = hasSession
      ? { sessionId: body.session as string, agent: await agentOf<Agent>(get, body.session as string) }
      : await openSession<Agent>(get, body.workspace as string, (body.title as string | undefined)?.trim() || "Autodev");
    const started = deps.workflows.run({
      ...(body.args !== undefined && { args: body.args }),
      ...(typeof body.provider === "string" && body.provider !== "" && { provider: body.provider }),
      parent: agent,
    });
    // The board owns the result; the response returns as soon as the run exists.
    started.result.catch(() => undefined);
    return Response.json({ runId: started.runId, jobId: started.jobId ?? null, provider: started.provider, sessionId }, { headers: HEADERS });
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : error instanceof SyntaxError ? 400 : 422;
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status, headers: HEADERS });
  }
}

export function mountAutodevWeb(ctx: AutodevWebContext, deps: WebDeps): void {
  ctx.inject(["connection"], (web) => {
    web.effect(() => web.connection.fetch.register({
      path: AUTODEV_API,
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: (request) => autodevRequest(deps, request),
    }), "tack-autodev: browser API");
  });
}
