/** `GET /api/tack/footage`: what the Footage panel draws (./views.ts). It only reads. */
import type { Footage, Row } from "./store.js";
import { calls, card, one, type Scope, swarm, units } from "./views.js";

export const FOOTAGE_API = "/api/tack/footage";

const HEADERS = { "Cache-Control": "no-store" };
const DAY = 24 * 3600_000;
/** An answer is kept for this many times the time it took, so looking never takes more than a small part of the host's. */
const REST = 20;

const kept = new WeakMap<Footage, Map<string, { until: number; answer: string }>>();

/** What a session or everything can be narrowed to: its runs, the latest first. */
function runsOf(footage: Footage, session: number | undefined, since: number): Row[] {
  const rows = footage.all("SELECT * FROM calls WHERE kind IN ('run', 'agent', 'item') AND kind = 'run' AND start >= ? ORDER BY start DESC", since);
  return (session === undefined ? rows : rows.filter((row) => row.session === session)).slice(0, 50);
}

export function footageRequest(footage: Footage | undefined, request: Request, installed: () => readonly string[], now = Date.now()): Response {
  const { searchParams } = new URL(request.url);
  if (footage === undefined) return Response.json({ error: "Footage is not recorded here; tack web's log says why." }, { status: 503, headers: HEADERS });
  const answers = kept.get(footage) ?? new Map<string, { until: number; answer: string }>();
  kept.set(footage, answers);
  const key = searchParams.toString();
  const old = answers.get(key);
  if (old !== undefined && old.until > now) return new Response(old.answer, { headers: { ...HEADERS, "Content-Type": "application/json" } });
  const began = performance.now();
  const found = answerTo(footage, searchParams, installed, now);
  if (found === undefined) return Response.json({ error: "No such agent in the record." }, { status: 404, headers: HEADERS });
  const answer = JSON.stringify(found);
  for (const [other, { until }] of answers) if (until <= now) answers.delete(other);
  answers.set(key, { until: now + (performance.now() - began) * REST, answer });
  return new Response(answer, { headers: { ...HEADERS, "Content-Type": "application/json" } });
}

function answerTo(footage: Footage, params: URLSearchParams, installed: () => readonly string[], now: number): unknown {
  const view = params.get("view") ?? "swarm";
  const id = Number(params.get("id") ?? Number.NaN);
  if (view === "card") return card(footage, id, now);

  const sessionKey = params.get("session");
  const session = sessionKey === null ? undefined : (footage.find(sessionKey)?.id ?? -1);
  // One session: all that is kept of it. Everything: the last day.
  const since = session === undefined ? now - DAY : 0;
  const runs = runsOf(footage, session, since);
  const asked = params.get("run");
  const run = asked === "all" ? undefined : (runs.find((one) => String(one.id) === asked) ?? (session === undefined ? undefined : runs[0]));
  const scope: Scope = { since, ...(session !== undefined && { session }), ...(run !== undefined && { run: run.id }) };
  const about = {
    run: run?.id ?? "all",
    runs: runs.map(({ id: number, name, start, ms, outcome }) => ({ id: number, name, start, ms, outcome })),
    now,
  };
  if (view === "calls") return { ...about, calls: calls(footage, scope, now, installed()) };
  if (view === "one") {
    const choices = units(footage, scope, now);
    // Without subagents, the conversation itself.
    const chosen = Number.isNaN(id) ? (choices[0]?.id ?? session) : id;
    return { ...about, choices, one: chosen === undefined || chosen < 0 ? null : (one(footage, chosen, now) ?? null) };
  }
  return { ...about, swarm: swarm(footage, scope, now) };
}
