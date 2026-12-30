/**
 * The Spur panel's API, on DSH Connection's authenticated owner routes
 * (`/api/tack/spur`). GET describes the loop and lists spur runs on
 * the board (one run with `?run=`); POST starts a run, carries one on or cancels one.
 *
 * Every run belongs to a session. The panel starts one in the open
 * conversation (`session`); `tack spur run` names a workspace directory
 * instead, and a new titled session is opened there (@tack/devkit), so the
 * browser lists it and its conversation receives the return value.
 */
import { findWorkspaceRoot, readRunView } from "@tack/lab";
import { cost } from "./cost.js";
import { chainOf, pace } from "./pace.js";
import { runProgress } from "./progress.js";
import { isPipeline, type RunView } from "./runs.js";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { agentOf, openSession } from "@tack/devkit";
import { describeWorkflow, providers, type Workflows, type WorkflowsConfig } from "./host.js";
import { LOOP } from "./loop/meta.js";
import { hasJournal, readJournalMeta } from "./loop/journal.js";
import type { Item, PauseMode, StopPolicy } from "./loop/types.js";
import { journalDirectory } from "./persist.js";
import { type Change, resumable, resumeRun } from "./resume.js";

export const SPUR_API = "/api/tack/spur";

export interface SpurWebContext {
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

export async function spurRequest(deps: WebDeps, request: Request): Promise<Response> {
  const board = deps.workflows.board;
  // A run and those it carries on count as one.
  const paces = (run: RunView) => {
    if (isPipeline(run)) return {};
    const chain = chainOf(board, run);
    return { pace: pace(chain), cost: cost(chain) };
  };
  const canResume = (run: RunView) => resumable(board, run, deps.config.persist ? journalDirectory() : undefined);
  try {
    const url = new URL(request.url);
    if (request.method === "GET") {
      const runId = url.searchParams.get("run");
      if (runId !== null) {
        let run = board.get(runId);
        if (run === undefined && deps.config.persist) {
          const journals = journalDirectory();
          const meta = hasJournal(journals, runId) ? readJournalMeta(journals, runId) : undefined;
          if (meta !== undefined) {
            run = {
              id: runId,
              name: LOOP.name,
              description: LOOP.description,
              phases: (LOOP.phases ?? []).map((p) => ({ title: p.title, ...(p.detail !== undefined && { detail: p.detail }) })),
              status: meta.stopPolicy && meta.stopPolicy !== "immediate" ? "completed" : "error",
              ...(meta.stopPolicy !== undefined && { stopPolicy: meta.stopPolicy }),
              ...(meta.resumedAs !== undefined && { resumedAs: meta.resumedAs }),
              agents: [],
              lines: [],
              startedAt: meta.startedAt ?? new Date(0).toISOString(),
              saved: {
                provider: meta.provider ?? deps.config.provider,
                sessionId: meta.sessionId ?? "",
                cwd: meta.cwd ?? "",
                ...(meta.args !== undefined && { args: meta.args }),
              },
            };
          }
        }
        if (run === undefined || run.saved === undefined) return Response.json({ error: "This spur run is not on the board (Tack restarted, or it was pruned)." }, { status: 404, headers: HEADERS });
        const root = run.journalLocation?.root ?? (run.saved.cwd ? findWorkspaceRoot(run.saved.cwd) : undefined);
        const journal = root && await readRunView(root, "spur", run.name, {
          workflowRun: run.id, execution: run.journalLocation?.execution,
        }).catch(() => undefined);
        return Response.json({ run: { ...run, journal, progress: runProgress(run), ...paces(run), cancellable: board.canCancel(run.id), resumable: canResume(run) } }, { headers: HEADERS });
      }
      // Enough to pick a run from; `?run=` has all of it. Only runs this plugin started: the board also sees scripts the model runs with DSH's own `workflow` tool.
      const sessionId = url.searchParams.get("session");
      const runs = board.list().filter((run) => run.saved !== undefined && (sessionId === null || run.saved.sessionId === sessionId)).map(({ id, name, status, phase, startedAt, endedAt, saved }) => ({ id, name, status, phase, startedAt, endedAt, sessionId: saved!.sessionId, provider: saved!.provider }));
      return Response.json({
        spur: describeWorkflow(LOOP),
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
      if (typeof body.run !== "string" || !board.cancel(body.run)) return Response.json({ error: "Only a live spur run can be cancelled here." }, { status: 409, headers: HEADERS });
      return Response.json({ cancelled: body.run }, { headers: HEADERS });
    }
    if (body.action === "end") {
      if (typeof body.run !== "string" || !board.end(body.run)) return Response.json({ error: "Only a live run of the spur loop can end after its steps." }, { status: 409, headers: HEADERS });
      return Response.json({ ending: body.run }, { headers: HEADERS });
    }
    if (body.action === "stop") {
      const policy = body.policy;
      if (typeof body.run !== "string" || typeof policy !== "string" || !["immediate", "after_steps", "after_items", "after_queue"].includes(policy)) {
        return Response.json({ error: "stop needs run and policy (immediate, after_steps, after_items, or after_queue)." }, { status: 400, headers: HEADERS });
      }
      const outcome = board.stop(body.run, policy as StopPolicy);
      if (!outcome.stopped) return Response.json({ error: "Only a live spur run can be stopped here." }, { status: 409, headers: HEADERS });
      return Response.json({ stopped: body.run, policy, status: outcome.status }, { headers: HEADERS });
    }
    if (body.action === "pause") {
      if (typeof body.run !== "string") return Response.json({ error: "Name the run to pause." }, { status: 400, headers: HEADERS });
      if (body.mode !== undefined && body.mode !== "immediate" && body.mode !== "after_steps") {
        return Response.json({ error: "pause mode must be immediate or after_steps." }, { status: 400, headers: HEADERS });
      }
      try {
        return Response.json({ paused: body.run, status: board.pause(body.run, (body.mode as PauseMode | undefined) ?? "after_steps") }, { headers: HEADERS });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409, headers: HEADERS });
      }
    }
    if (body.action === "unpause") {
      if (typeof body.run !== "string") return Response.json({ error: "Name the run to unpause." }, { status: 400, headers: HEADERS });
      try {
        return Response.json({ resumed: body.run, status: board.unpause(body.run) }, { headers: HEADERS });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 409, headers: HEADERS });
      }
    }
    if (body.action === "add") {
      if (typeof body.run !== "string") return Response.json({ error: "Name the run." }, { status: 400, headers: HEADERS });
      const text = (value: unknown) => typeof value === "string" && value.trim() !== "";
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0 || !items.every((one) => isRecord(one) && /^[a-z0-9][a-z0-9-]*$/.test(String(one.slug)) && text(one.title) && text(one.acceptance) && ["capability", "backend", "perf", "refactor", "tooling"].includes(String(one.kind)))) return Response.json({ error: "items must be a list, each with a slug, kind, title and acceptance" }, { status: 400, headers: HEADERS });
      return Response.json({ said: board.tell(body.run, { kind: "add", items: items as unknown as Item[] }) }, { headers: HEADERS });
    }
    if (body.action === "resume") {
      if (typeof body.run !== "string") return Response.json({ error: "Name the run to carry on." }, { status: 400, headers: HEADERS });
      if (body.agents !== undefined && !(Number.isSafeInteger(body.agents) && (body.agents as number) > 0)) return Response.json({ error: "agents must be a positive whole number" }, { status: 400, headers: HEADERS });
      if (body.args !== undefined && !isRecord(body.args)) return Response.json({ error: "args must be a JSON object" }, { status: 400, headers: HEADERS });
      if (body.gpu_budget !== undefined && !(Number.isSafeInteger(body.gpu_budget) && (body.gpu_budget as number) >= 0)) return Response.json({ error: "gpu_budget must be a whole number of GPUs, 0 or more" }, { status: 400, headers: HEADERS });
      if (body.more_waves !== undefined && !(Number.isSafeInteger(body.more_waves) && (body.more_waves as number) > 0)) return Response.json({ error: "more_waves must be a positive whole number" }, { status: 400, headers: HEADERS });
      if (body.provider !== undefined && (typeof body.provider !== "string" || body.provider.trim() === "")) return Response.json({ error: "provider must be the name of a subagent provider" }, { status: 400, headers: HEADERS });
      const change: Change = {
        ...(body.args !== undefined && { args: body.args }),
        ...(body.agents !== undefined && { agents: body.agents as number }),
        ...(body.gpu_budget !== undefined && { gpus: body.gpu_budget as number }),
        ...(body.more_waves !== undefined && { moreWaves: body.more_waves as number }),
        ...(body.provider !== undefined && { provider: body.provider as string }),
      };
      const started = await resumeRun(
        board,
        deps.workflows,
        (sessionId) => agentOf<Agent>((service) => deps.get(service), sessionId),
        body.run,
        change,
        {
          journals: deps.config.persist ? journalDirectory() : undefined,
          fallbackProvider: deps.config.provider,
          openFallback: async (cwd) => openSession<Agent>((service) => deps.get(service), cwd, "Spur"),
        },
      );
      started.result.catch(() => undefined);
      return Response.json({ runId: started.runId, jobId: started.jobId ?? null, provider: started.provider, sessionId: started.sessionId }, { headers: HEADERS });
    }
    if (body.action !== "run") return Response.json({ error: "action must be run, resume, add, pause, unpause, stop, cancel or end" }, { status: 400, headers: HEADERS });
    const hasSession = typeof body.session === "string" && body.session !== "";
    const hasWorkspace = typeof body.workspace === "string" && body.workspace !== "";
    if (hasSession === hasWorkspace) return Response.json({ error: "Pick a conversation first (session), or name a workspace directory to open a new one in: the run belongs to its session." }, { status: 400, headers: HEADERS });
    if (body.args !== undefined && !isRecord(body.args)) return Response.json({ error: "args must be a JSON object" }, { status: 400, headers: HEADERS });
    if (body.title !== undefined && typeof body.title !== "string") return Response.json({ error: "title must be a string" }, { status: 400, headers: HEADERS });
    const get = (service: string) => deps.get(service);
    const { sessionId, agent } = hasSession
      ? { sessionId: body.session as string, agent: await agentOf<Agent>(get, body.session as string) }
      : await openSession<Agent>(get, body.workspace as string, (body.title as string | undefined)?.trim() || "Spur");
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

export function mountSpurWeb(ctx: SpurWebContext, deps: WebDeps): void {
  ctx.inject(["connection"], (web) => {
    web.effect(() => web.connection.fetch.register({
      path: SPUR_API,
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: (request) => spurRequest(deps, request),
    }), "tack-spur: browser API");
  });
}
