/**
 * The Hone panel's HTTP API (`/api/tack/hone`) on DSH Connection's authenticated
 * owner routes. GET lists runs (or returns one run and its log with `?run=`); POST starts
 * runs, locks a stricter verifier, promotes a version, and
 * pauses, resumes, ends or stops runs. Versions come from the verifier alone.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { openSession, projectRoot, sessionCwd, sessionExists, type SessionHost } from "@tack/devkit";
import { readLog } from "./log.js";
import { losses, readProfile } from "./profile.js";
import type { Runner } from "./runner.js";
import type { HoneStore } from "./store.js";
import { recordsOf } from "./trees.js";
import type { VerifierProtocol } from "./types.js";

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
  runner: Pick<Runner, "start" | "resume" | "pause" | "stop" | "finish" | "tighten">;
  provider: string;
  get: SessionHost;
}

const refusal = (message: string, status = 400) => Object.assign(new Error(message), { status });
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const amount = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const limits = (v: unknown): VerifierProtocol["invariants"] | undefined => (Array.isArray(v) ? v.filter((one) => isRecord(one) && isText(one.name) && isText(one.limit)) : undefined);
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const providers = (get: SessionHost): string[] => (get("subagents") as { list(): string[] } | undefined)?.list() ?? [];

async function act(deps: HoneWebDeps, body: Record<string, unknown>): Promise<object> {
  const { store, runner, get } = deps;
  const text = (key: string) => (isText(body[key]) ? body[key] : undefined);
  const action = String(body.action ?? "");
  switch (action) {
    case "run": {
      if (!isText(body.target)) throw refusal("target must be a non-empty string.");
      if (!isText(body.verifierDir) || !isText(body.verifierCommand)) throw refusal("verifierDir and verifierCommand are required: without a verifier nothing counts.");
      let sessionId = isText(body.session) ? body.session : undefined;
      let cwd = isText(body.workspace) ? body.workspace : process.cwd();
      if (!sessionId) {
        // One session for a target: its next run joins the last one.
        const target = body.target.trim();
        const last = store.list().find((run) => run.target === target && run.cwd === projectRoot(cwd))?.sessionId;
        sessionId = last !== undefined && (await sessionExists(get, last)) ? last : (await openSession<Agent>(get, cwd, `Hone: ${target}`)).sessionId;
      } else {
        try {
          const agent = (get("sessionController") as { getAgent?(id: string): Agent } | undefined)?.getAgent?.(sessionId);
          if (agent) cwd = sessionCwd(get, agent);
        } catch {
          // Keep default cwd if session lookup is unavailable.
        }
      }
      const run = await runner.start({
        target: body.target.trim(),
        goal: text("goal"),
        sessionId,
        cwd,
        provider: text("provider") ?? deps.provider,
        base: text("base"),
        verifierDir: body.verifierDir,
        verifierCommand: body.verifierCommand,
        oracle: text("oracle"),
        device: text("device"),
        invariants: limits(body.invariants),
        notes: text("notes"),
        profile: text("profile"),
        model: text("model"),
        effort: text("effort"),
        agents: amount(body.agents),
        rounds: amount(body.rounds),
        hours: amount(body.hours),
        patience: amount(body.patience),
        minGain: amount(body.minGain),
        repairs: amount(body.repairs),
        agentMinutes: amount(body.agentMinutes),
        verifierMinutes: amount(body.verifierMinutes),
      });
      return { runId: run.id, run };
    }
    case "verifier": {
      if (!isText(body.run)) throw refusal("run is required.");
      if (!isText(body.verifierDir)) throw refusal("verifierDir is required.");
      const changes = { command: text("command"), device: text("device"), changelog: text("changelog"), invariants: limits(body.invariants) };
      return { run: runner.tighten(body.run, body.verifierDir, Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))) };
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
      const { run } = body;
      return { run: action === "pause" ? runner.pause(run) : action === "resume" ? runner.resume(run, { provider: text("provider"), model: text("model"), effort: text("effort"), notes: text("notes"), profile: text("profile"), rounds: amount(body.rounds) }) : action === "complete" ? runner.finish(run) : await runner.stop(run) };
    }
    default:
      throw refusal(`action must be one of run, verifier, promote, pause, resume, stop, complete`);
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
      const records = recordsOf(run.cwd, run.id);
      // The newest version that was profiled: the best one, until the next round profiles what it starts from.
      const profiled = run.versions.toReversed().flatMap(({ commit }) => (commit && readProfile(records, commit)) || [])[0];
      return Response.json({ run, log: readLog(records), ...(profiled && { losses: losses(profiled), profile: profiled }) }, { headers });
    }
    const session = searchParams.get("session");
    return Response.json(
      {
        provider: deps.provider,
        providers: providers(deps.get),
        runs: deps.store.list(session).map(({ id: runId, target, status, stage, round, updatedAt, sessionId }) => ({
          id: runId,
          name: target,
          target,
          status,
          stage,
          round,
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
