/**
 * `/api/tack/taskforge`, on DSH Connection's owner routes: the batches for
 * the browser's Taskforge tab and for `tack taskforge batch ...`.
 *
 *   GET  ?session=ID           the items bound to that session
 *   GET  ?waiting=1            only {sessions}: the sessions whose item waits for a person (the shell asks every few seconds)
 *   GET                        every batch
 *   POST {action: "run", manifest | manifestPath}
 *   POST {action: "reply", dir, item, text, decision?}
 *   POST {action: "stop", dir} | {action: "cancel", dir, item}
 */
import { findWorkspaceRoot, readRunView } from "@tack/lab";
import { readManifest, type TaskforgeHost } from "./service.js";

export const TASKFORGE_API = "/api/tack/taskforge";

const HEADERS = { "Cache-Control": "no-store" };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: HEADERS });

export async function taskforgeRequest(host: TaskforgeHost, request: Request): Promise<Response> {
  try {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (params.has("waiting")) return json({ sessions: host.waiting() });
      const session = params.get("session");
      if (params.has("journal")) {
        const batch = host.list().find((row) => row.dir === params.get("dir"));
        const item = batch?.items.find((row) => row.id === params.get("item"));
        if (!batch || !item) return json({ error: "Unknown item" }, 404);
        const root = item.run && findWorkspaceRoot(item.run);
        const journal = root && await readRunView(root, "taskforge", batch.name, { parameters: { item: item.id } });
        return json({ journal });
      }
      return json(session === null ? { batches: host.list() } : { items: host.forSession(session) });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const body: unknown = await request.json();
    if (!isRecord(body)) return json({ error: "Expected a JSON object." }, 400);
    const text = (name: string) => {
      const value = body[name];
      if (typeof value !== "string" || value === "") throw Object.assign(new Error(`${name} is required`), { status: 400 });
      return value;
    };
    switch (body.action) {
      case "run":
        return json({ batch: await host.run(readManifest(body)) });
      case "reply":
        host.reply(text("dir"), text("item"), text("text"), typeof body.decision === "string" ? body.decision : undefined);
        return json({ queued: true });
      case "stop":
        return json({ stopped: await host.stop(text("dir")) });
      case "cancel":
        return json({ cancelled: await host.cancel(text("dir"), text("item")) });
      default:
        return json({ error: "action must be run, reply, stop or cancel" }, 400);
    }
  } catch (error) {
    const status = (error as { status?: number }).status ?? 500;
    return json({ error: error instanceof Error ? error.message : String(error) }, status);
  }
}
