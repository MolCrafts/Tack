/**
 * The owner's management API, mounted on DSH Connection's authenticated
 * routes (owner only; everyone else gets 403 from the host).
 *
 *   GET  /api/superagent            status, tasks, health
 *   GET  /api/superagent?task=KEY   one task
 *   GET  /api/superagent?session=ID the tasks of one DSH session
 *   GET  /api/superagent?waiting=1  only `{sessions}`: the sessions whose task waits for a person (the shell asks every few seconds)
 * Every task carries `sessionId`, the DSH session it belongs to (./sessions.ts).
 *   POST /api/superagent  {action: pause|resume|retry|cancel|enqueue, ...}
 */
import { readRunView } from "@tack/lab";
import type { Engine } from "../core/engine.js";

const HEADERS = { "Cache-Control": "no-store" };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

export async function control(engine: Engine, body: Record<string, unknown>): Promise<unknown> {
  switch (body.action) {
    case "pause":
      await engine.setPaused(true);
      return { paused: true };
    case "resume":
      await engine.setPaused(false);
      return { paused: false };
    case "retry":
    case "cancel": {
      if (typeof body.task !== "string") throw Object.assign(new Error("task (owner/repo#number) is required"), { status: 400 });
      const task = body.action === "retry" ? await engine.retry(body.task) : await engine.cancel(body.task);
      if (task === undefined) throw Object.assign(new Error(`no task ${body.task}`), { status: 404 });
      return { task: task.key, stage: task.stage };
    }
    case "enqueue": {
      const { repo, number, instruction, driver } = body;
      if (typeof repo !== "string" || typeof number !== "number" || typeof instruction !== "string" || instruction.trim() === "") {
        throw Object.assign(new Error("enqueue needs repo, number and instruction"), { status: 400 });
      }
      if (driver !== undefined && driver !== "codex" && driver !== "claude") throw Object.assign(new Error("driver must be codex or claude"), { status: 400 });
      const disposition = await engine.enqueue({ repo, number, body: instruction, ...(driver !== undefined && { driver }) });
      if (disposition === "filtered") throw Object.assign(new Error(`${repo} is not one of the configured repositories`), { status: 422 });
      return { queued: `${repo}#${number}` };
    }
    default:
      throw Object.assign(new Error("action must be pause, resume, retry, cancel or enqueue"), { status: 400 });
  }
}

export async function handle(engine: Engine, request: Request, sessionOf: (key: string) => string | undefined = () => undefined, workspaceOf?: (repo: string) => string | undefined): Promise<Response> {
  try {
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      if (params.has("waiting")) return json({ sessions: engine.waitingForPerson().flatMap((key) => sessionOf(key) ?? []) });
      const snapshot = engine.snapshot();
      const tasks = snapshot.tasks.map((task) => {
        const sessionId = sessionOf(task.key);
        return sessionId === undefined ? task : { ...task, sessionId };
      });
      const key = params.get("task");
      if (key !== null) {
        const task = tasks.find((t) => t.key === key);
        if (task && params.has("journal")) {
          const root = workspaceOf?.(task.repo);
          const journal = root && await readRunView(root, "superagent", task.repo.replace("/", "-"), { parameters: { number: task.number } });
          return json({ journal });
        }
        return task === undefined ? json({ error: `no task ${key}` }, 404) : json({ task });
      }
      const session = params.get("session");
      return json({ ...snapshot, tasks: session === null ? tasks : tasks.filter((t) => "sessionId" in t && t.sessionId === session) });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const body = (await request.json()) as unknown;
    if (typeof body !== "object" || body === null || Array.isArray(body)) return json({ error: "Expected a JSON object." }, 400);
    return json(await control(engine, body as Record<string, unknown>));
  } catch (error) {
    const status = (error as { status?: number }).status ?? (error instanceof SyntaxError ? 400 : 500);
    return json({ error: error instanceof Error ? error.message : String(error) }, status);
  }
}
