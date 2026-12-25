/**
 * `/api/tack/compute`, on DSH Connection's owner routes: the ledger for the
 * browser and for `tack compute` (terminals and shell-only workers). A
 * submit names the session it belongs to, or a workspace to open a new
 * session in (@tack/devkit), so no job is without one.
 */
import { agentOf, openSession } from "@tack/devkit";
import { listed } from "./ledger.js";
import type { ComputeService } from "./service.js";

export const COMPUTE_API = "/api/tack/compute";

/** The longest a request is held, in seconds: under the minute after which proxies give up on one. */
const HOLD_S = 50;

const HEADERS = { "Cache-Control": "no-store" };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string, status: number) => Response.json({ error: message }, { status, headers: HEADERS });

export async function computeRequest(service: ComputeService, get: (service: string) => unknown, request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const id = url.searchParams.get("job");
      if (id !== null) {
        // `wait=<seconds>`: answered when the job ends, or as it is by then.
        const wait = Math.min(Number(url.searchParams.get("wait")), HOLD_S);
        const job = wait > 0 ? await service.waitFor(id, wait * 1000, request.signal) : service.get(id);
        return job === undefined ? fail(`no compute job ${id}`, 404) : Response.json({ job }, { headers: HEADERS });
      }
      const sessionId = url.searchParams.get("session") ?? undefined;
      return Response.json({ jobs: service.list(sessionId === undefined ? {} : { sessionId }).map(listed) }, { headers: HEADERS });
    }
    if (request.method !== "POST") return fail("Method not allowed", 405);
    const body: unknown = await request.json();
    if (!isRecord(body)) return fail("Expected a JSON object.", 400);
    if (body.action === "cancel" || body.action === "logs") {
      if (typeof body.job !== "string") return fail("job is required", 400);
      if (body.action === "cancel") return Response.json({ job: await service.cancel(body.job) }, { headers: HEADERS });
      return Response.json({ text: await service.logs(body.job, body.stream === "stderr" ? "stderr" : "stdout") }, { headers: HEADERS });
    }
    if (body.action === "delete") {
      const ids = Array.isArray(body.jobs) ? body.jobs.map(String) : undefined;
      const sessionId = typeof body.session === "string" && body.session !== "" ? body.session : undefined;
      if ((ids === undefined || ids.length === 0) && sessionId === undefined) return fail("name the jobs to delete, or a session", 400);
      return Response.json(await service.delete({ ...(ids !== undefined && ids.length > 0 ? { ids } : {}), ...(sessionId !== undefined && { sessionId }) }), { headers: HEADERS });
    }
    if (body.action !== "submit") return fail("action must be submit, cancel, delete or logs", 400);
    if (typeof body.label !== "string" || body.label === "") return fail("label is required", 400);
    const hasSession = typeof body.session === "string" && body.session !== "";
    const hasWorkspace = typeof body.workspace === "string" && body.workspace !== "";
    if (hasSession === hasWorkspace) return fail("name the session the job belongs to, or a workspace directory to open a new session in", 400);
    const sessionId = hasSession ? (await agentOf(get, body.session as string), body.session as string) : (await openSession(get, body.workspace as string, `Compute: ${body.label}`)).sessionId;
    const job = await service.submit({
      label: body.label,
      sessionId,
      plugin: typeof body.plugin === "string" ? body.plugin : "cli",
      ...(Array.isArray(body.argv) && { argv: body.argv.map(String) }),
      ...(isRecord(body.spec) && { spec: body.spec }),
      ...(typeof body.image === "string" && { image: body.image }),
      ...(Array.isArray(body.mounts) && { mounts: body.mounts as { source: string; target: string }[] }),
      ...(isRecord(body.env) && { env: body.env as Record<string, string> }),
      ...(typeof body.gpus === "number" && { gpus: body.gpus }),
      ...(typeof body.cpus === "number" && { cpus: body.cpus }),
      ...(typeof body.memory_gib === "number" && { memory_gib: body.memory_gib }),
      ...(typeof body.time_limit_seconds === "number" && { time_limit_seconds: body.time_limit_seconds }),
      ...(typeof body.project_root === "string" && { projectRoot: body.project_root }),
      ...(typeof body.cluster === "string" && { cluster: body.cluster }),
      ...(typeof body.cwd === "string" && { cwd: body.cwd }),
      ...(typeof body.request_key === "string" && { requestKey: body.request_key }),
    });
    return Response.json({ job }, { headers: HEADERS });
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : error instanceof SyntaxError ? 400 : 422;
    return fail(error instanceof Error ? error.message : String(error), status);
  }
}
