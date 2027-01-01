/**
 * The Spur panel's API, on DSH Connection's authenticated owner routes
 * (`/api/tack/spur`). GET describes the loop and lists spur runs on
 * the board (one run with `?run=`); POST starts a run, carries one on or tells one something.
 *
 * Every run belongs to a session. The panel starts one in the open
 * conversation (`session`); `tack spur run` names a workspace directory
 * instead, and a new titled session is opened there (@tack/devkit), so the
 * browser lists it and its conversation receives the return value.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { agentOf, openSession, type SessionHost } from "@tack/devkit";
import { readRunView } from "@tack/lab";
import type { Effort } from "./core/effort.js";
import { cost } from "./cost.js";
import { providers, SPUR_API, type Workflows } from "./host.js";
import { LOOP } from "./loop/meta.js";
import type { Item, PauseMode, StopPolicy } from "./loop/types.js";
import { chainOf, pace } from "./pace.js";
import { runProgress } from "./progress.js";
import { fromJournal, resumable, resumeRun } from "./resume.js";
import { createRoleStore, ROLE_IDS, type RoleId, type RoleStore, type SkillOption } from "./roles.js";
import type { RunView } from "./runs.js";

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
  /** The provider of a run that names none. */
  provider: string;
  /** Where the runs' journals are, if they are kept. */
  journals?: string;
  get: SessionHost;
  roles?: RoleStore;
  skills?: () => SkillOption[];
}

const refusal = (message: string, status = 400) => Object.assign(new Error(message), { status });

interface Body {
  action: string;
  run: string;
  session?: string;
  workspace?: string;
  title?: string;
  provider?: string;
  args?: Record<string, unknown>;
  agents?: number;
  gpu_budget?: number;
  more_waves?: number;
  mode?: PauseMode;
  policy: StopPolicy;
  items: Item[];
  role: RoleId;
  effort?: Effort;
  prompt?: string;
  skills?: string[];
  reset?: boolean;
}

type Check = [what: string, holds: (value: unknown) => boolean];
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string" && value.trim() !== "";
const oneOf = (...names: unknown[]): Check => [`one of ${names.join(", ")}`, (value) => names.includes(value)];
const whole = (least: number): Check => [`a whole number, ${least} or more`, (value) => Number.isSafeInteger(value) && (value as number) >= least];
const TEXT: Check = ["a text that is not empty", isText];
const KIND = oneOf("capability", "backend", "perf", "refactor", "tooling");
const isItem = (one: unknown) => isRecord(one) && /^[a-z0-9][a-z0-9-]*$/.test(String(one.slug)) && KIND[1](one.kind) && isText(one.title) && isText(one.acceptance);

const FIELDS: Record<Exclude<keyof Body, "action">, Check> = {
  run: TEXT,
  session: TEXT,
  workspace: TEXT,
  title: TEXT,
  provider: ["a string", (value) => typeof value === "string"],
  args: ["a JSON object", isRecord],
  agents: whole(1),
  gpu_budget: whole(0),
  more_waves: whole(1),
  mode: oneOf("immediate", "after_steps"),
  policy: oneOf("immediate", "after_steps", "after_items", "after_queue"),
  items: ["a list, each with a slug, kind, title and acceptance", (value) => Array.isArray(value) && value.length > 0 && value.every(isItem)],
  role: oneOf(...ROLE_IDS),
  effort: oneOf("low", "medium", "high", "xhigh", "max", "ultra"),
  prompt: ["a string", (value) => typeof value === "string"],
  skills: ["a list of skill names", (value) => Array.isArray(value) && value.every((one) => typeof one === "string")],
  reset: ["a boolean", (value) => typeof value === "boolean"],
};

/** What a request may ask, and the fields it has to have for that. */
const ACTIONS: Record<string, (keyof typeof FIELDS)[]> = { run: [], resume: ["run"], add: ["run", "items"], pause: ["run"], unpause: ["run"], stop: ["run", "policy"], cancel: ["run"], end: ["run"], role: ["role"] };

/** The one place where what came over HTTP is checked. */
function checked(body: unknown): Body {
  if (!isRecord(body)) throw refusal("Expected a JSON object.");
  const needs = ACTIONS[String(body.action)];
  if (needs === undefined) throw refusal(`action must be one of ${Object.keys(ACTIONS).join(", ")}`);
  for (const [name, [what, holds]] of Object.entries(FIELDS) as [keyof typeof FIELDS, Check][]) {
    if (body[name] === undefined ? needs.includes(name) : !holds(body[name])) throw refusal(`${name} must be ${what}`);
  }
  if (body.action !== "role" && body.provider !== undefined && !isText(body.provider)) throw refusal("provider must be a text that is not empty");
  if (body.action === "run" && (body.session === undefined) === (body.workspace === undefined)) throw refusal("Pick a conversation first (session), or name a workspace directory to open a new one in: the run belongs to its session.");
  return body as unknown as Body;
}

async function shown({ workflows: { board }, journals }: WebDeps, id: string) {
  const run = board.get(id) ?? fromJournal(id, journals);
  if (!run?.saved) throw refusal("This spur run is not on the board (Tack restarted, or it was pruned).", 404);
  const { journalLocation: at } = run;
  // A run and those it carries on count as one.
  const chain = chainOf(board, run);
  return {
    run: {
      ...run,
      journal: at && (await readRunView(at.root, "spur", run.name, { workflowRun: id, execution: at.execution })),
      progress: runProgress(run), pace: pace(chain), cost: cost(chain),
      cancellable: board.canCancel(id), resumable: resumable(run, journals),
    },
  };
}

/** Enough to pick a run from. Only runs this plugin started: the board also sees scripts the model runs with DSH's own `workflow` tool. */
function listed({ workflows: { board }, provider, get, roles, skills }: WebDeps, session: string | null) {
  const { phases, ...loop } = LOOP;
  return {
    spur: { ...loop, phases: phases!.map(({ title }) => title) },
    provider,
    providers: providers(get),
    roles: (roles ?? createRoleStore()).list(),
    skills: skills ? skills() : [],
    runs: board.list().flatMap(({ id, name, status, phase, startedAt, endedAt, saved }) =>
      saved === undefined || (session !== null && saved.sessionId !== session) ? [] : [{ id, name, status, phase, startedAt, endedAt, sessionId: saved.sessionId, provider: saved.provider }]),
    checkedAt: new Date().toISOString(),
  };
}

async function act({ workflows, journals, get, roles }: WebDeps, body: Body): Promise<object> {
  const { board } = workflows;
  const { action, run, args, provider } = body;
  const agent = (session: string) => agentOf<Agent>(get, session);
  const open = (cwd: string) => openSession<Agent>(get, cwd, body.title ?? "Spur");
  const started = ({ runId, jobId = null, provider, sessionId }: { runId: string; jobId?: string | null; provider: string; sessionId: string }) => ({ runId, jobId, provider, sessionId });
  switch (action) {
    case "role": {
      if (!roles) throw refusal("Role configuration is not available in this host.", 503);
      return { roles: roles.update(body.role, { provider: body.provider, effort: body.effort, prompt: body.prompt, skills: body.skills, reset: body.reset }) };
    }
    case "cancel":
      board.cancel(run);
      return { cancelled: run };
    case "end":
      board.end(run);
      return { ending: run };
    case "stop": {
      const { policy } = body;
      if (policy === "immediate") board.cancel(run);
      return { stopped: run, policy, status: policy === "immediate" ? "cancelled" : board.tell(run, { kind: "stop", policy }) };
    }
    case "pause":
      return { paused: run, status: board.tell(run, { kind: "pause", mode: body.mode }) };
    case "unpause":
      return { resumed: run, status: board.tell(run, { kind: "unpause" }) };
    case "add":
      return { said: board.tell(run, { kind: "add", items: body.items }) };
    case "resume":
      return started(await resumeRun(board, workflows, agent, run, { args, provider, agents: body.agents, gpus: body.gpu_budget, moreWaves: body.more_waves }, { journals, openFallback: open }));
    default: {
      const { sessionId, agent: parent } = body.session === undefined ? await open(body.workspace!) : { sessionId: body.session, agent: await agent(body.session) };
      return started({ ...workflows.run({ args, provider, parent }), sessionId });
    }
  }
}

export async function spurRequest(deps: WebDeps, request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  try {
    const { searchParams: asked } = new URL(request.url);
    const run = asked.get("run");
    const answer = request.method === "POST" ? await act(deps, checked(await request.json())) : run === null ? listed(deps, asked.get("session")) : await shown(deps, run);
    return Response.json(answer, { headers });
  } catch (error) {
    const { message, status = error instanceof SyntaxError ? 400 : 422 } = error as Error & { status?: number };
    return Response.json({ error: message }, { status, headers });
  }
}

export function mountSpurWeb(ctx: SpurWebContext, deps: WebDeps): void {
  ctx.inject(["connection"], (web) => {
    web.effect(() => web.connection.fetch.register({ path: SPUR_API, methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => spurRequest(deps, request) }), "tack-spur: browser API");
  });
}
