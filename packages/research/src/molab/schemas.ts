/**
 * The parts of molab's HTTP responses Tack reads. Unknown fields pass through:
 * molab owns these shapes, Tack only relies on the fields named here.
 */
import { z } from "zod";

const Row = z.looseObject({});

export const Experiment = z.looseObject({
  id: z.string(),
  projectId: z.string(),
  name: z.string(),
  path: z.string(),
  ref: z.string(),
});
export type Experiment = z.infer<typeof Experiment>;

export const Run = z.looseObject({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  projectId: z.string(),
  experimentId: z.string(),
});
export type Run = z.infer<typeof Run>;

export const Execution = z.looseObject({
  id: z.string(),
  runId: z.string(),
  mode: z.string(),
  status: z.string(),
  createdAt: z.string(),
  finishedAt: z.string().nullish(),
  error: z.unknown().optional(),
  /** Where molab ran it: `local` (the molab host) or a registered molq target. */
  executor: z.looseObject({ backend: z.string().optional(), target: z.string().optional() }).nullish(),
});
export type Execution = z.infer<typeof Execution>;

/** `GET /api/workspace/context`: molab's structural snapshot for agents. */
export const WorkspaceContext = z.looseObject({
  workspace: z.looseObject({ id: z.string(), name: z.string(), root: z.string() }),
  focus: Row,
  projects: z.array(z.looseObject({ id: z.string() })).default([]),
  experiments: z.array(z.looseObject({ id: z.string() })).default([]),
  recentRuns: z.array(z.looseObject({ runId: z.string(), experimentId: z.string() })).default([]),
  failedRuns: z.array(z.looseObject({ runId: z.string(), experimentId: z.string() })).default([]),
  runningRuns: z.array(z.looseObject({ runId: z.string(), experimentId: z.string() })).default([]),
  knowledge: z.array(z.looseObject({ path: z.string(), cls: z.string(), title: z.string() })).default([]),
});
export type WorkspaceContext = z.infer<typeof WorkspaceContext>;

/** `GET .../executions/{id}/outputs`: one attempt's registered results and files. */
export const ExecutionOutputs = z.looseObject({
  executionId: z.string(),
  stdout: z.string().nullish(),
  stderr: z.string().nullish(),
  results: z.record(z.string(), z.unknown()).default({}),
  assets: z.array(z.looseObject({ id: z.string(), projectId: z.string().nullish(), runId: z.string().nullish(), executionId: z.string().nullish() })).default([]),
  evidence: z.array(Row).default([]),
  unregistered: z.array(Row).default([]),
});
export type ExecutionOutputs = z.infer<typeof ExecutionOutputs>;

/** `GET /api/knowledge/graph`: every document of the served scope and the typed edges between them and to molab refs. */
export const NoteSummary = z.looseObject({
  name: z.string(), relPath: z.string(), cls: z.string(), title: z.string().nullish(), updatedAt: z.string().nullish(),
  status: z.string().nullish(), verdict: z.string().nullish(),
  items: z.object({ open: z.number(), done: z.number(), blocked: z.number() }).nullish(),
});
export type NoteSummary = z.infer<typeof NoteSummary>;

export const EdgeRole = z.enum(["derived_from", "cites", "supports", "contradicts", "references"]);
export type EdgeRole = z.infer<typeof EdgeRole>;
export const KnowledgeGraph = z.looseObject({
  nodes: z.array(NoteSummary),
  edges: z.array(z.looseObject({ source: z.string(), target: z.string(), role: EdgeRole, kind: z.string() })),
});
export type KnowledgeGraph = z.infer<typeof KnowledgeGraph>;

/** `GET /api/workspace/runs`: the served scope's runs, each with its attempts. */
export const WorkspaceRuns = z.looseObject({
  runs: z.array(z.looseObject({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    projectName: z.string().nullish(),
    experimentId: z.string(),
    experimentName: z.string().nullish(),
    executions: z.array(z.looseObject({ executionId: z.string(), status: z.string(), startedAt: z.string().nullish(), errorMessage: z.string().nullish(), backend: z.string().nullish() })),
  })),
});
export type WorkspaceRuns = z.infer<typeof WorkspaceRuns>;

/** `GET …/executions/{id}/workflow`: one attempt's node journal (`workflow` is null until it exists). */
const LoopIteration = z.object({
  index: z.number(), status: z.enum(["pending", "running", "completed", "failed"]), route: z.string().nullable(),
  forced_exit: z.boolean(), started_at: z.string().nullable(), finished_at: z.string().nullable(), tasks: z.record(z.string(), z.string()),
});
const Workflow = z.looseObject({
  task_configs: z.array(z.looseObject({})).default([]),
  loops: z.array(z.object({
    until: z.string(), body: z.array(z.string()), max_iters: z.number(), on_exit: z.string().nullable(), iterations: z.array(LoopIteration),
  })).optional(),
  parallels: z.array(z.object({
    body: z.string(), map_over: z.string(), join: z.string(), max_concurrency: z.number().nullable(), width: z.number().nullable(),
    elements: z.object({ pending: z.number(), running: z.number(), completed: z.number(), failed: z.number() }),
  })).optional(),
});
export const Journal = z.looseObject({ status: z.string(), workflow: Workflow.nullable() });
export type Journal = z.infer<typeof Journal>;

export const LogChunk = z.looseObject({ text: z.string(), nextOffset: z.number(), eof: z.boolean() });
export type LogChunk = z.infer<typeof LogChunk>;

/** `GET /api/knowledge`: the same document summaries as the graph. */
export const KnowledgeList = z.looseObject({
  notes: z.array(NoteSummary),
});
export type KnowledgeList = z.infer<typeof KnowledgeList>;

/** `GET /api/knowledge/note`: raw editor body, narrative and resolved relations. */
export const KnowledgeDoc = z.looseObject({
  name: z.string(), relPath: z.string(), cls: z.string(), body: z.string(),
  narrative: z.string(),
  relations: z.array(z.object({
    id: z.number().int(), role: EdgeRole, target: z.string(), label: z.string(),
    kind: z.enum(["document", "missing", "ref", "external"]),
  })),
  fields: z.record(z.string(), z.unknown()).nullish(),
});
export type KnowledgeDoc = z.infer<typeof KnowledgeDoc>;

export const SearchHits = z.looseObject({
  hits: z.array(z.looseObject({ path: z.string(), title: z.string(), cls: z.string() })),
  truncated: z.boolean(),
});
export type SearchHits = z.infer<typeof SearchHits>;

/**
 * `GET /api/projects/{project}/experiments/{experiment}/workflow/dry-run`:
 * the waves, branches and runs a workflow would produce, without creating
 * anything.
 */
export const DryRun = z.looseObject({
  experiment: z.looseObject({ id: z.string(), name: z.string(), path: z.string() }),
  workflow: z.looseObject({ name: z.string() }),
  waves: z.array(z.array(z.string())).default([]),
  branches: z.array(z.looseObject({ source: z.string(), label: z.string().default(""), target: z.string() })).default([]),
  runs: z.array(z.looseObject({ params: z.record(z.string(), z.unknown()).default({}) })).default([]),
  source: z.enum(["code", "stored"]).default("stored"),
  entrypoint: z.string().nullish(),
});
export type DryRun = z.infer<typeof DryRun>;

/** The knowledge classes molab writes. */
export const KNOWLEDGE_CLASSES = ["Note", "Goal", "Literature", "Report", "Finding", "Plan", "Roadmap", "Todo", "Milestone", "Observation", "Hypothesis", "Decision", "Manuscript"] as const;
export type KnowledgeClass = (typeof KNOWLEDGE_CLASSES)[number];
