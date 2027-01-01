/**
 * The Hone panel's HTTP API (`/api/tack/hone`) on DSH Connection's authenticated
 * owner routes. GET lists runs (or returns one run with `?run=`); POST creates
 * runs, submits verified candidates, posts to the shared message board, tightens
 * the immutable verifier protocol, promotes frontier winners, or pauses/stops runs.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { openSession, sessionCwd, type SessionHost } from "@tack/devkit";
import type { HoneStore } from "./store.js";
import type { BoardKind, HoldoutResult, PhysicsCheck, SystemScore } from "./types.js";
import { runExternalVerifier } from "./verifier.js";

export const HONE_API = "/api/tack/hone";

export interface HoneWebContext {
  inject(
    names: string[],
    callback: (ctx: {
      connection: {
        fetch: {
          register(route: {
            path: string;
            methods: ("GET" | "POST")[];
            requestBody: "buffered";
            fetch(request: Request): Promise<Response>;
          }): () => Promise<void>;
        };
      };
      effect(execute: () => () => Promise<void>, label?: string): void;
    }) => void,
  ): unknown;
}

export interface HoneWebDeps {
  store: HoneStore;
  provider: string;
  get: SessionHost;
}

const refusal = (message: string, status = 400) => Object.assign(new Error(message), { status });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const providers = (get: SessionHost): string[] => (get("subagents") as { list(): string[] } | undefined)?.list() ?? [];

async function act(deps: HoneWebDeps, body: Record<string, unknown>): Promise<object> {
  const { store, get } = deps;
  const action = String(body.action ?? "");
  switch (action) {
    case "run": {
      if (!isText(body.target)) throw refusal("target must be a non-empty string.");
      let sessionId = isText(body.session) ? body.session : undefined;
      let cwd = isText(body.workspace) ? body.workspace : process.cwd();
      if (!sessionId) {
        const opened = await openSession<Agent>(get, cwd, `Hone: ${body.target}`);
        sessionId = opened.sessionId;
      } else {
        try {
          const agent = (get("sessionController") as { getAgent?(id: string): Agent } | undefined)?.getAgent?.(sessionId);
          if (agent) cwd = sessionCwd(get, agent);
        } catch {
          // Keep default cwd if session lookup is unavailable.
        }
      }
      const run = store.create({
        target: body.target.trim(),
        goal: isText(body.goal) ? body.goal : undefined,
        sessionId,
        cwd,
        provider: isText(body.provider) ? body.provider : deps.provider,
        agents: typeof body.agents === "number" && body.agents >= 1 ? Math.floor(body.agents) : 8,
        oracle: isText(body.oracle) ? body.oracle : undefined,
        device: isText(body.device) ? body.device : undefined,
        verifierCommand: isText(body.verifierCommand) ? body.verifierCommand : undefined,
        baselineScore: typeof body.baselineScore === "number" && body.baselineScore > 0 ? body.baselineScore : 1.0,
      });
      return { runId: run.id, run };
    }
    case "submit": {
      if (!isText(body.run)) throw refusal("run is required.");
      if (!isText(body.title)) throw refusal("title is required.");
      const existing = store.get(body.run);
      if (!existing) throw refusal(`Hone run "${body.run}" not found.`, 404);
      let ok = typeof body.ok === "boolean" ? body.ok : true;
      let systems = Array.isArray(body.systems) ? (body.systems as SystemScore[]) : [];
      let checks = Array.isArray(body.checks) ? (body.checks as PhysicsCheck[]) : [];
      let holdout = isRecord(body.holdout) ? (body.holdout as unknown as HoldoutResult) : undefined;
      let note = isText(body.note) ? body.note : "";
      if (isText(body.candidateCwd) && existing.verifier.command) {
        const verdict = await runExternalVerifier(existing.verifier.command, {
          cwd: existing.cwd,
          candidateCwd: body.candidateCwd,
          commit: isText(body.commit) ? body.commit : undefined,
        });
        ok = verdict.ok;
        systems = verdict.systems;
        checks = verdict.checks;
        holdout = verdict.holdout ?? holdout;
        note = verdict.note ?? note;
      }
      const run = store.submit(body.run, {
        id: isText(body.id) ? body.id : undefined,
        hours: typeof body.hours === "number" ? body.hours : undefined,
        score: typeof body.score === "number" ? body.score : undefined,
        ok,
        commit: isText(body.commit) ? body.commit : undefined,
        author: isText(body.author) ? body.author : "agent",
        title: body.title,
        note,
        parents: Array.isArray(body.parents) ? body.parents.filter(isText) : undefined,
        systems,
        checks,
        holdout,
      });
      return { run };
    }
    case "board": {
      if (!isText(body.run)) throw refusal("run is required.");
      if (!isText(body.text)) throw refusal("text is required.");
      const kind = (["breakthrough", "dead_end", "bottleneck", "combined"].includes(String(body.kind))
        ? String(body.kind)
        : "bottleneck") as BoardKind;
      const run = store.post(body.run, {
        kind,
        agent: isText(body.agent) ? body.agent : "agent",
        text: body.text,
        version: isText(body.version) ? body.version : undefined,
        hours: typeof body.hours === "number" ? body.hours : undefined,
      });
      return { run };
    }
    case "verifier": {
      if (!isText(body.run)) throw refusal("run is required.");
      const run = store.tightenVerifier(body.run, {
        digest: isText(body.digest) ? body.digest : undefined,
        command: isText(body.command) ? body.command : undefined,
        device: isText(body.device) ? body.device : undefined,
        holdoutScope: isText(body.holdoutScope) ? body.holdoutScope : undefined,
        changelog: isText(body.changelog) ? body.changelog : undefined,
        invariants: Array.isArray(body.invariants) ? (body.invariants as { name: string; limit: string }[]) : undefined,
        invalidateIds: Array.isArray(body.invalidateIds) ? body.invalidateIds.filter(isText) : undefined,
      });
      return { run };
    }
    case "promote": {
      if (!isText(body.run) || !isText(body.version)) throw refusal("run and version are required.");
      return { run: store.promote(body.run, body.version) };
    }
    case "pause":
    case "resume":
    case "stop":
    case "complete": {
      if (!isText(body.run)) throw refusal("run is required.");
      const next = action === "pause" ? "paused" : action === "resume" ? "running" : action === "complete" ? "completed" : "stopped";
      return { run: store.setStatus(body.run, next) };
    }
    default:
      throw refusal(`action must be one of run, submit, board, verifier, promote, pause, resume, stop, complete`);
  }
}

export async function honeRequest(deps: HoneWebDeps, request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { searchParams } = new URL(request.url);
    const id = searchParams.get("run");
    if (request.method === "POST") {
      const parsed = await request.json();
      if (!isRecord(parsed)) throw refusal("Expected a JSON object.");
      return Response.json(await act(deps, parsed), { headers });
    }
    if (id !== null) {
      const run = deps.store.get(id);
      if (!run) throw refusal(`Hone run "${id}" not found.`, 404);
      return Response.json({ run }, { headers });
    }
    const session = searchParams.get("session");
    return Response.json(
      {
        provider: deps.provider,
        providers: providers(deps.get),
        runs: deps.store.list(session).map(({ id: runId, target, status, bestScore, baselineScore, updatedAt, sessionId }) => ({
          id: runId,
          name: target,
          target,
          status,
          bestScore,
          baselineScore,
          updatedAt,
          sessionId,
        })),
      },
      { headers },
    );
  } catch (error) {
    const { message, status = error instanceof SyntaxError ? 400 : 422 } = error as Error & { status?: number };
    return Response.json({ error: message }, { status, headers });
  }
}

export function mountHoneWeb(ctx: HoneWebContext, deps: HoneWebDeps): void {
  ctx.inject(["connection"], (web) => {
    web.effect(
      () =>
        web.connection.fetch.register({
          path: HONE_API,
          methods: ["GET", "POST"],
          requestBody: "buffered",
          fetch: (request) => honeRequest(deps, request),
        }),
      "tack-hone: browser API",
    );
  });
}
