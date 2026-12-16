/**
 * Research in tack web (docs/specs/normalization.md, phase 4): every molab
 * execution a session starts belongs to that session. `bindSessions` watches
 * `molab_start_execution` results through DSH's `tools/post-execute` hook,
 * keeps the executions in a storage domain, follows them in molab, carries
 * each as a `research` job in its session, and serves {@link RESEARCH_API}
 * for the Research canvas.
 */
import { z } from "zod";
import type { MolabClient, RunLocator } from "../molab/client.js";
import { type Jobs, type KvTable, type SessionExecution, SessionExecutions, startedExecution } from "./executions.js";

export const RESEARCH_API = "/api/tack/research";

const HEADERS = { "Cache-Control": "no-store" };
const STREAMS = ["run", "stdout", "stderr", "assets"] as const;
type Stream = (typeof STREAMS)[number];

/** The molab reads the Research canvas needs. */
export type ResearchReads = Pick<MolabClient, "context" | "knowledgeGraph" | "listKnowledge" | "readDoc" | "workspaceRuns" | "journal" | "log" | "outputs">;

export function domainSpec(): unknown {
  return { name: "research", version: 1, layout: "single", invalidRecords: "backup-and-skip", tables: { executions: { valueSchema: z.looseObject({}) } } };
}

/** Every attempt of the served scope, one row each. */
async function executions(molab: ResearchReads) {
  const { runs } = await molab.workspaceRuns();
  return runs.flatMap((run) => run.executions.map(({ executionId, status, startedAt, errorMessage, backend }) => ({
    project: run.projectId, projectName: run.projectName, experiment: run.experimentId, experimentName: run.experimentName,
    run: run.id, runName: run.name, execution: executionId, status, startedAt, errorMessage, backend,
  })));
}

async function documents(molab: ResearchReads) {
  // A project may have documents before its first run. Its name belongs to the served scope.
  const [{ nodes, edges }, { projects, workspace, focus }] = await Promise.all([molab.knowledgeGraph(), molab.context()]);
  const project = projects.length === 1 ? projects[0] : projects.find((p) => p.id === focus.projectId);
  return {
    scope: typeof project?.name === "string" ? project.name : workspace.name,
    notes: nodes.map(({ relPath, title, name, cls, status, verdict, items, updatedAt }) => ({ relPath, title, name, cls, status, verdict, items, updatedAt })),
    edges: edges.map(({ source, target, role, kind }) => ({ source, target, role, kind })),
  };
}

/** One document, only when the served scope lists it. */
async function document(molab: ResearchReads, path: string): Promise<Response> {
  const { notes } = await molab.listKnowledge();
  if (!notes.some((note) => note.relPath === path)) return Response.json({ error: "Unknown research document" }, { status: 404, headers: HEADERS });
  const { narrative, relations, fields, cls, name } = await molab.readDoc(path);
  return Response.json({ narrative, relations, fields, cls, name }, { headers: HEADERS });
}

/** A journal or a stream, only for an execution identity the served scope lists. */
async function attempt(molab: ResearchReads, query: URLSearchParams): Promise<Response> {
  const row = (await executions(molab)).find((e) => e.run === query.get("run") && e.execution === query.get("execution"));
  if (row === undefined) return Response.json({ error: "Unknown execution" }, { status: 404, headers: HEADERS });
  const at: RunLocator = { project: row.project, experiment: row.experiment, run: row.run };
  const stream = query.get("stream");
  if (stream === null) return Response.json(await molab.journal(at, row.execution), { headers: HEADERS });
  const offset = Number(query.get("offset") ?? "0");
  if (!STREAMS.includes(stream as Stream) || !Number.isSafeInteger(offset) || offset < 0) {
    return Response.json({ error: "Unknown execution stream or offset" }, { status: 400, headers: HEADERS });
  }
  if (stream !== "assets") return Response.json(await molab.log(at, row.execution, stream as Exclude<Stream, "assets">, offset), { headers: HEADERS });
  const { assets } = await molab.outputs(at, row.execution);
  return Response.json({ assets: assets.map(({ title, task, ref, size, mediaType }) => ({ title, task, ref, size, mediaType })) }, { headers: HEADERS });
}

/**
 * `GET /api/tack/research`: `?session=<id>` the executions a session started,
 * `?graph` the documents and their edges, `?note=<path>` one document,
 * `?runs` every attempt, `?run=&execution=` its journal and, with
 * `&stream=run|stdout|stderr|assets&offset=`, its logs or assets.
 */
export async function researchRequest(service: SessionExecutions, request: Request, molab: ResearchReads): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers: HEADERS });
  const query = new URL(request.url).searchParams;
  const session = query.get("session");
  if (session !== null) return Response.json({ executions: service.list({ sessionId: session }) }, { headers: HEADERS });
  try {
    if (query.has("graph")) return Response.json(await documents(molab), { headers: HEADERS });
    const note = query.get("note");
    if (note !== null) return await document(molab, note);
    if (query.has("runs")) return Response.json({ executions: await executions(molab) }, { headers: HEADERS });
    if (query.has("execution")) return await attempt(molab, query);
  } catch (error) {
    return Response.json({ error: `Cannot read the configured Molab project: ${error instanceof Error ? error.message : String(error)}` }, { status: 502, headers: HEADERS });
  }
  return Response.json({ error: "Name session, graph, note, runs or execution" }, { status: 400, headers: HEADERS });
}

/** The run a `molab_start_execution` call named. */
export function locatorOf(args: unknown): RunLocator | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { project, experiment, run } = args as Record<string, unknown>;
  return typeof project === "string" && typeof experiment === "string" && typeof run === "string" ? { project, experiment, run } : undefined;
}

interface Domain {
  table(name: string): unknown;
  close(): Promise<void>;
}

/** The parts of the plugin context the session binding uses. */
export interface SessionContext {
  storageDomain: { open(spec: unknown): Promise<Domain> };
  get(name: string): unknown;
  on(event: "tools/post-execute", listener: (exec: { name: string; arguments: unknown; agent?: { session: { id: unknown } } }, result: unknown, next: () => Promise<unknown>) => Promise<unknown>): unknown;
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject(names: ["connection"], callback: (ctx: SessionContext & { connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } } }) => void): unknown;
  logger: { warn(message: string): void };
}

/** Bind every execution a session starts to that session, and serve the Research canvas. */
export async function bindSessions(ctx: SessionContext, molab: MolabClient, pollMs: number): Promise<void> {
  const domain = await ctx.storageDomain.open(domainSpec());
  const controller = () => ctx.get("sessionController") as { resolveAgent(id: string): Promise<{ agent: unknown } | { error: unknown }> } | undefined;
  const service = new SessionExecutions({
    table: domain.table("executions") as KvTable<SessionExecution>,
    molab,
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    ensureSession: async (sessionId) => {
      const found = await controller()?.resolveAgent(sessionId).catch(() => undefined);
      return found !== undefined && "agent" in found;
    },
    logger: ctx.logger,
  });
  ctx.on("tools/post-execute", async (exec, result, next) => {
    if (exec.name === "molab_start_execution") {
      const execution = startedExecution(result);
      const at = locatorOf(exec.arguments);
      const sessionId = exec.agent?.session.id;
      if (execution !== undefined && at !== undefined && sessionId !== undefined) {
        void service.started(String(sessionId), at, execution).catch((error: unknown) => ctx.logger.warn(`tack-research: cannot record ${execution.id}: ${String(error)}`));
      }
    }
    return next();
  });
  ctx.effect(() => {
    void service.start(pollMs).catch((error: unknown) => ctx.logger.warn(`tack-research: start failed: ${String(error)}`));
    return async () => {
      service.stop();
      await domain.close();
    };
  }, "tack-research: session executions");
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: RESEARCH_API, methods: ["GET"], requestBody: "buffered", fetch: (request) => researchRequest(service, request, molab) }), "tack-research: API");
  });
}
