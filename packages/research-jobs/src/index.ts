/**
 * `tack-research-jobs` (research profile): every molab execution Research
 * starts belongs to the session that started it (docs/specs/normalization.md,
 * phase 4). It watches `molab_start_execution` results through DSH's
 * `tools/post-execute` hook, so Research's own tools are untouched; it keeps
 * the executions in a storage domain, follows them in molab, carries each as
 * a `research` job in its session, and serves `/api/tack/research` for the
 * Research tab.
 */
import { z } from "zod";
import { MolabReader } from "./molab.js";
import { type Jobs, type KvTable, type ResearchJob, ResearchJobs, startedExecution } from "./service.js";

export const name = "tack-research-jobs";
export const inject = ["storageDomain"];

export { ResearchJobs, startedExecution, type ResearchJob } from "./service.js";
export { MolabReader, TERMINAL } from "./molab.js";

export const RESEARCH_API = "/api/tack/research";

interface Domain {
  table(name: string): unknown;
  close(): Promise<void>;
}

interface Context {
  storageDomain: { open(spec: unknown): Promise<Domain> };
  get(name: string): unknown;
  on(event: "tools/post-execute", listener: (exec: { name: string; arguments: unknown; agent?: { session: { id: unknown } } }, result: unknown, next: () => Promise<unknown>) => Promise<unknown>): unknown;
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject(names: ["connection"], callback: (ctx: Context & { connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } } }) => void): unknown;
  logger: { warn(message: string): void };
}

const Config = z.object({
  molab: z.object({ url: z.string().default("http://localhost:8000"), tokenEnv: z.string().default("MOLAB_TOKEN") }).default({ url: "http://localhost:8000", tokenEnv: "MOLAB_TOKEN" }),
  pollMs: z.number().int().min(1000).default(30_000),
});

export function domainSpec(): unknown {
  return { name: "research_jobs", version: 1, layout: "single", invalidRecords: "backup-and-skip", tables: { executions: { valueSchema: z.looseObject({}) } } };
}

const HEADERS = { "Cache-Control": "no-store" };

export async function researchRequest(service: ResearchJobs, request: Request, reader?: Pick<MolabReader, "notes" | "note" | "graph"> & Partial<Pick<MolabReader, "workspace" | "workflow" | "detail">>): Promise<Response> {
  if (request.method !== "GET") return Response.json({ error: "Method not allowed" }, { status: 405, headers: HEADERS });
  const query = new URL(request.url).searchParams;
  const session = query.get("session");
  if (reader?.workspace && (query.has("workspace") || query.has("workflow"))) {
    try {
      const executions = await reader.workspace();
      if (query.has("workspace")) return Response.json({ executions }, { headers: HEADERS });
      const at = executions.find((row) => row.run === query.get("run") && row.execution === query.get("execution"));
      if (!at || !reader.workflow) return Response.json({ error: "Unknown execution" }, { status: 404, headers: HEADERS });
      const stream = query.get("stream");
      if (stream !== null) {
        const offset = Number(query.get("offset") ?? "0");
        if (!reader.detail || !["run", "stdout", "stderr", "assets"].includes(stream) || !Number.isSafeInteger(offset) || offset < 0) {
          return Response.json({ error: "Unknown execution stream or offset" }, { status: 400, headers: HEADERS });
        }
        return Response.json(await reader.detail(at, at.execution, stream as "run" | "stdout" | "stderr" | "assets", offset), { headers: HEADERS });
      }
      return Response.json(await reader.workflow(at, at.execution), { headers: HEADERS });
    } catch {
      return Response.json({ error: "Cannot read the execution journal." }, { status: 502, headers: HEADERS });
    }
  }
  if (reader && query.has("notes")) {
    const path = query.get("path");
    try {
      if (path === null && query.has("graph")) return Response.json(await reader.graph(), { headers: HEADERS });
      const notes = await reader.notes();
      if (path === null) return Response.json({ notes }, { headers: HEADERS });
      if (!notes.some((note) => note.relPath === path)) return Response.json({ error: "Unknown research document" }, { status: 404, headers: HEADERS });
      return Response.json(await reader.note(path), { headers: HEADERS });
    } catch {
      return Response.json({ error: "Cannot read the configured Molab project. Check MOLAB_URL and the Molab service." }, { status: 502, headers: HEADERS });
    }
  }
  return Response.json({ executions: service.list(session === null ? {} : { sessionId: session }) }, { headers: HEADERS });
}

/** The run a `molab_start_execution` call named. */
export function locatorOf(args: unknown): { project: string; experiment: string; run: string } | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const { project, experiment, run } = args as Record<string, unknown>;
  return typeof project === "string" && typeof experiment === "string" && typeof run === "string" ? { project, experiment, run } : undefined;
}

export async function apply(ctx: Context, rawConfig: unknown): Promise<void> {
  const config = Config.parse(rawConfig ?? {});
  const domain = await ctx.storageDomain.open(domainSpec());
  const molab = new MolabReader(() => {
    const token = process.env[config.molab.tokenEnv];
    return { url: config.molab.url, ...(token !== undefined && token !== "" && { token }) };
  });
  const controller = () => ctx.get("sessionController") as { resolveAgent(id: string): Promise<{ agent: unknown } | { error: unknown }> } | undefined;
  const service = new ResearchJobs({
    table: domain.table("executions") as KvTable<ResearchJob>,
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
        void service.started(String(sessionId), at, execution).catch((error: unknown) => ctx.logger.warn(`tack-research-jobs: cannot record ${execution.id}: ${String(error)}`));
      }
    }
    return next();
  });
  ctx.effect(() => {
    void service.start(config.pollMs).catch((error: unknown) => ctx.logger.warn(`tack-research-jobs: start failed: ${String(error)}`));
    return async () => {
      service.stop();
      await domain.close();
    };
  }, "tack-research-jobs: watcher");
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: RESEARCH_API, methods: ["GET"], requestBody: "buffered", fetch: (request) => researchRequest(service, request, molab) }), "tack-research-jobs: API");
  });
}
