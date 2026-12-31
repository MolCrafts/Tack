/**
 * `/api/tack/compute`, on DSH Connection's owner routes: the ledger for the
 * browser and for `tack compute`. Nothing is submitted here: that is molq's.
 */
import { listed } from "./ledger.js";
import type { ComputeService } from "./service.js";

export const COMPUTE_API = "/api/tack/compute";

const HEADERS = { "Cache-Control": "no-store" };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const fail = (message: string, status: number) => Response.json({ error: message }, { status, headers: HEADERS });

export async function computeRequest(service: ComputeService, request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const id = url.searchParams.get("job");
      if (id !== null) {
        const job = service.get(id);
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
    return fail("action must be cancel, delete or logs", 400);
  } catch (error) {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : error instanceof SyntaxError ? 400 : 422;
    return fail(error instanceof Error ? error.message : String(error), status);
  }
}
