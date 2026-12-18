/**
 * `tack-lab`: the one writer of molab Plans in Tack. The same four
 * operations serve the agent (DSH tools `lab_plan_*`), the terminal
 * (`tack lab plan …`) and other agents (`attach` operations, `tack mcp serve`).
 * A Plan is created once and then grows by appended segments (./plan.ts).
 */
import { appendPlan, createPlan, defaultPlanHost, listPlans, PlanError, type PlanSummary, type PlanView, readPlan } from "./plan.js";
import { sessionCwd, sessionIdOf, sessionWorkspaceRoot } from "./session.js";
import { findWorkspaceRoot, openWorkspace } from "./workspace.js";

export const name = "tack-lab";
export const inject = ["tools"];

/** Where an operation runs: the workspace root, the caller's directory in it, and who writes. */
export interface PlanScope {
  root: string;
  cwd: string;
  createdBy: string;
  session?: string;
}

/** A JSON Schema object for an operation's input. */
export interface InputSchema {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: false;
}

/** One operation, described once for every client. */
export interface PlanOperation {
  name: string;
  description: string;
  input: InputSchema;
  run(args: Record<string, unknown>, scope: PlanScope): PlanSummary[] | PlanView;
}

const hostProp = {
  type: "string",
  description: "The folder hosting the Plan, relative to the workspace root: '.', 'projects/<project>', 'projects/<project>/experiments/<experiment>'. Omitted, the deepest project, experiment or run containing the session's directory.",
};
const nameProp = { type: "string", description: "The Plan's name; its file is knowledges/<slug>.md under the host. Keep it stable: no date or version." };
const sourcesProp = {
  type: "array",
  items: { type: "string" },
  description: "What it rests on: workspace-relative paths (a knowledge document is cited, any other file is a source), molab: refs, URLs or DOIs.",
};

const str = (args: Record<string, unknown>, key: string, required = true): string | undefined => {
  const value = args[key];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string") throw new PlanError("bad-request", `${key} must be a string`);
  return value;
};
const list = (args: Record<string, unknown>, key: string): string[] | undefined => {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new PlanError("bad-request", `${key} must be a list of strings`);
  return value as string[];
};
const hostOf = (args: Record<string, unknown>, scope: PlanScope): string => str(args, "host", false) ?? defaultPlanHost(scope.root, scope.cwd);

export const PLAN_OPERATIONS: readonly PlanOperation[] = [
  {
    name: "lab_plan_list",
    description: "List the molab Plans in this workspace: name, path, host, segment count and revision.",
    input: { type: "object", properties: {}, additionalProperties: false },
    run: (_args, scope) => listPlans(scope.root),
  },
  {
    name: "lab_plan_read",
    description: "Read a molab Plan: its segments in order (the body it was created with, then each appended segment with when, by whom and in which session), its sources, and the revision to pass as base when appending.",
    input: { type: "object", properties: { name: nameProp, host: hostProp }, required: ["name"], additionalProperties: false },
    run: (args, scope) => readPlan(scope.root, { name: str(args, "name")!, host: hostOf(args, scope) }),
  },
  {
    name: "lab_plan_create",
    description: "Create a molab Plan: the question, the scope and the constraints of the work. Stages, work items and criteria go in a Roadmap, Todo and Milestone that cite the Plan. Refused when a Plan of that name exists: append to it instead of rewriting it.",
    input: {
      type: "object",
      properties: { name: nameProp, host: hostProp, body: { type: "string", description: "The Plan, in Markdown, starting with a # heading that names it." }, sources: { ...sourcesProp, minItems: 1 } },
      required: ["name", "body", "sources"],
      additionalProperties: false,
    },
    run: (args, scope) => {
      openWorkspace(scope.root);
      return createPlan(scope.root, { name: str(args, "name")!, host: hostOf(args, scope), body: str(args, "body")!, sources: list(args, "sources") ?? [], createdBy: scope.createdBy });
    },
  },
  {
    name: "lab_plan_append",
    description: "Append the next segment to a molab Plan (a new phase, a changed scope or constraint, what was decided since). Earlier segments are never changed; write only what is new. Pass base, the revision lab_plan_read returned: if the Plan changed since, the append is refused with the current Plan, so read the new segments and append again.",
    input: {
      type: "object",
      properties: {
        name: nameProp, host: hostProp,
        title: { type: "string", description: "The segment's heading, e.g. 'Phase III: moves'." },
        body: { type: "string", description: "The segment, in Markdown, without its heading." },
        sources: sourcesProp,
        base: { type: "string", description: "The revision this segment follows, from lab_plan_read or the last write." },
      },
      required: ["name", "title", "body"],
      additionalProperties: false,
    },
    run: (args, scope) => appendPlan(scope.root, {
      name: str(args, "name")!, host: hostOf(args, scope), title: str(args, "title")!, body: str(args, "body")!, createdBy: scope.createdBy,
      ...(list(args, "sources") !== undefined && { sources: list(args, "sources")! }),
      ...(str(args, "base", false) !== undefined && { base: str(args, "base", false)! }),
      ...(scope.session !== undefined && { session: scope.session }),
    }),
  },
];

/** Run an operation by name; a `PlanError` carries the code a client maps to its own error. */
export function runPlanOperation(operation: string, args: unknown, scope: PlanScope): PlanSummary[] | PlanView {
  const found = PLAN_OPERATIONS.find((item) => item.name === operation);
  if (found === undefined) throw new PlanError("not-found", `no operation ${operation}`);
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) throw new PlanError("bad-request", "arguments must be an object");
  const input = (args ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !(key in found.input.properties));
  if (unknown.length > 0) throw new PlanError("bad-request", `${operation} takes no ${unknown.join(", ")}`);
  return found.run(input, scope);
}

/** The scope of a directory: the molab workspace enclosing it. */
export function directoryScope(cwd: string, createdBy: string, session?: string): PlanScope {
  const root = findWorkspaceRoot(cwd);
  if (root === undefined) throw new PlanError("not-found", `${cwd} is in no molab workspace (no enclosing index.md of type workspace.root)`);
  return { root, cwd, createdBy, ...(session !== undefined && { session }) };
}

/** What the agent reads back: one line, then the Plan or the list as JSON. */
export function renderResult(operation: string, value: PlanSummary[] | PlanView): string {
  if (Array.isArray(value)) return value.length === 0 ? "No Plans in this workspace." : JSON.stringify(value, null, 2);
  const line = operation === "lab_plan_read" ? `Plan ${value.path}` : `Wrote ${value.path}`;
  return `${line}: ${value.segments} segment${value.segments === 1 ? "" : "s"}, revision ${value.revision}.\n${JSON.stringify(value, null, 2)}`;
}

interface ToolContext {
  tools: { register(definition: unknown): (() => void) | void };
  get?(name: string): unknown;
  effect?(execute: () => () => void): void;
}

export interface LabConfig {
  /** molab's `created_by` for documents this plugin writes. Default `tack`. */
  createdBy?: string;
}

const output = {
  schema: { type: "object", properties: { text: { type: "string" }, meta: { type: "object", additionalProperties: true } }, required: ["text", "meta"], additionalProperties: false },
  render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }],
  presentationMeta: (_args: unknown, value: unknown) => (value as { meta: Record<string, unknown> }).meta,
};

export function apply(ctx: ToolContext, config: LabConfig = {}): void {
  const createdBy = config.createdBy?.trim() || "tack";
  const get = (service: string): unknown => ctx.get?.(service);
  const dispose: ((() => void) | void)[] = [];
  for (const operation of PLAN_OPERATIONS) {
    dispose.push(ctx.tools.register({
      name: operation.name,
      description: operation.description,
      parameters: operation.input,
      output,
      execute: async (args: unknown, exec?: { agent?: unknown }) => {
        const cwd = sessionCwd(get, exec?.agent);
        const root = sessionWorkspaceRoot(get, exec?.agent);
        if (cwd === undefined || root === undefined) throw new Error("this session's directory is in no molab workspace or registered workspace; Plans need one");
        const session = sessionIdOf(exec?.agent);
        const value = runPlanOperation(operation.name, args, { root, cwd, createdBy, ...(session !== undefined && { session }) });
        return { text: renderResult(operation.name, value), meta: Array.isArray(value) ? { plans: value.length } : { path: value.path, segments: value.segments, revision: value.revision } };
      },
    }));
  }
  ctx.effect?.(() => () => {
    for (const undo of dispose) undo?.();
  });
}
