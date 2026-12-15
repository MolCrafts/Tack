/**
 * Workspace, project, experiment, run and execution, as molab lays them out
 * (molab `AGENTS.md`, "the shape any tool restructuring data into a molab
 * workspace must produce"):
 *
 *     <root>/index.md                                   type: workspace.root
 *     projects/<slug>/index.md                          type: workspace.project
 *       experiments/<slug>/index.md                     type: workspace.experiment
 *         runs/<k=v_…>/index.md                         type: workspace.run
 *           executions/eNN/{execution.json, workflow.json, run.log, alive}
 *
 * A writer here owns the records it creates. Opening an existing entity
 * reads its id and never rewrites its record; molab's derived `index:` block
 * is left to molab (`molab index sync`).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { hostname, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { appendText, readDoc, readJson, writeDoc, writeJsonAtomic } from "./files.js";
import {
  assetSlug,
  contentDigest,
  entitySlug,
  executionSeq,
  executionSlug,
  experimentDefinitionHash,
  JOURNAL_SCHEMA_VERSION,
  ref,
  runDefinitionHash,
  runSlug,
  SCHEMA_VERSION,
  slugify,
  uuid7,
  type JsonValue,
} from "./protocol.js";

/** Who is responsible for a fact (`workspace/history.py`, `AgentRef`). */
export interface AgentRef {
  id: string;
  type: "person" | "software" | "workflow" | "executor" | "system";
  name?: string;
}

const now = (): string => new Date().toISOString();

const ROOT_TYPE = "workspace.root";

/** Whether `dir/index.md` is a molab workspace root. */
export function isWorkspaceRoot(dir: string): boolean {
  return readDoc(join(dir, "index.md"))?.record.type === ROOT_TYPE;
}

/** The nearest ancestor-or-self of `path` that is a workspace root. */
export function findWorkspaceRoot(path: string): string | undefined {
  let current = resolve(path);
  for (;;) {
    if (isWorkspaceRoot(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/**
 * Where a session's records go: the workspace root enclosing its working
 * directory, else the deepest host workspace directory (DSH's registered
 * workspaces) that contains it, which is then made a workspace root. Plugins
 * keep no root of their own.
 */
export function resolveWorkspaceRoot(cwd: string, hostWorkspaces: readonly string[] = []): string | undefined {
  const enclosing = findWorkspaceRoot(cwd);
  if (enclosing !== undefined) return enclosing;
  const target = resolve(cwd);
  let best: string | undefined;
  for (const candidate of hostWorkspaces) {
    const dir = resolve(candidate);
    if ((target === dir || target.startsWith(`${dir}/`)) && (best === undefined || dir.length > best.length)) best = dir;
  }
  return best;
}

/** Open a workspace root, writing its `index.md` when the directory is not one yet. */
export function openWorkspace(root: string, options: { name?: string } = {}): Workspace {
  const dir = resolve(root);
  const path = join(dir, "index.md");
  const doc = readDoc(path);
  if (doc?.record.type === ROOT_TYPE && typeof doc.record.id === "string") return new Workspace(dir, doc.record.id);
  if (doc !== undefined && doc.record.type !== undefined) throw new Error(`${path} is a ${String(doc.record.type)} record, not a workspace root`);
  const id = uuid7();
  const name = options.name ?? basename(dir);
  writeDoc(path, { record: { type: ROOT_TYPE, id, name, created_at: now(), targets: [], schema_version: SCHEMA_VERSION }, body: doc?.body ?? `# ${name}\n` });
  return new Workspace(dir, id);
}

/** Read an entity's record, or write a new one. Returns the record. */
function openRecord(path: string, type: string, create: () => Record<string, unknown>, body: string): Record<string, unknown> {
  const doc = readDoc(path);
  if (doc !== undefined && doc.record.type !== undefined) {
    if (doc.record.type !== type || typeof doc.record.id !== "string") throw new Error(`${path} is not a ${type} record`);
    return doc.record;
  }
  const record = { ...create(), schema_version: SCHEMA_VERSION };
  writeDoc(path, { record, body });
  return record;
}

/** Options for a knowledge document (molab `docs/en/guide/knowledge.md`). */
export interface KnowledgeInput {
  /** Document class: Note, Plan, Observation, Finding, Report, Decision, Milestone, … */
  cls: string;
  name: string;
  body: string;
  /** Who wrote it, as molab's `created_by` string. */
  createdBy: string;
  tags?: string[];
  /** Fields the class declares, written into the frontmatter. */
  fields?: Record<string, JsonValue>;
  /** `- [@role label](target)` lines appended to the body; a target may be a `molab:` reference. */
  links?: { role: "derived_from" | "supports" | "contradicts" | "cites" | "references"; label: string; target: string }[];
  /** File name without extension; defaults to the name, slugified with Unicode letters kept. */
  slug?: string;
}

/** Options for an asset registration. */
export interface AssetInput {
  title: string;
  /** The file or directory copied into the asset slot. */
  source: string;
  createdBy: AgentRef;
  mediaType?: string;
  tags?: Record<string, string>;
  /** Provenance of an import (default: the source's path). */
  uri?: string;
}

/** A registered asset. */
export interface AssetRecord {
  id: string;
  ref: string;
  dir: string;
  path: string;
}

/** Something that hosts knowledge documents and assets. */
abstract class Host {
  constructor(readonly dir: string) {}

  /** Write (or replace) a knowledge document under `knowledges/`. Returns its path. */
  knowledge(input: KnowledgeInput): string {
    const slug = input.slug ?? (slugify(input.name, 120, true) || "note");
    const path = join(this.dir, "knowledges", `${slug}.md`);
    const previous = readDoc(path);
    const createdAt = typeof previous?.record.created_at === "string" ? previous.record.created_at : now();
    const links = (input.links ?? []).map((link) => `- [@${link.role} ${link.label}](${link.target})`);
    const body = links.length > 0 ? `${input.body.trimEnd()}\n\n${links.join("\n")}\n` : input.body;
    writeDoc(path, {
      record: { class: input.cls, name: input.name, created_by: input.createdBy, created_at: createdAt, tags: input.tags ?? [], ...input.fields },
      body,
    });
    return path;
  }

  /**
   * @internal Write the asset slot `container/assets/<slot>`. A slot holds one
   * asset; registering the same title again replaces its bytes and keeps its id.
   */
  writeAsset(container: string, slot: string, input: AssetInput, origin: Record<string, JsonValue>): AssetRecord {
    const dir = join(container, "assets", slot);
    const previous = readJson<{ id?: unknown; file?: unknown }>(join(dir, "asset.json"));
    if (typeof previous?.file === "string") rmSync(join(dir, previous.file), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const isDirectory = statSync(input.source).isDirectory();
    const file = isDirectory ? "payload" : basename(input.source);
    const path = join(dir, file);
    cpSync(input.source, path, { recursive: true });
    const id = typeof previous?.id === "string" ? previous.id : uuid7();
    writeJsonAtomic(join(dir, "asset.json"), {
      id,
      title: input.title,
      content: contentDigest(path),
      media_type: input.mediaType ?? null,
      origin,
      file,
      created_at: now(),
      created_by: input.createdBy,
      tags: input.tags ?? {},
      schema_version: SCHEMA_VERSION,
    });
    return { id, ref: ref({ asset: id }), dir, path };
  }

  /** Copy a file or directory in as an imported asset of this host. */
  importAsset(input: AssetInput): AssetRecord {
    return this.writeAsset(this.dir, assetSlug(input.title), input, { kind: "import", uri: input.uri ?? resolve(input.source) });
  }
}

export class Workspace extends Host {
  constructor(dir: string, readonly id: string) {
    super(dir);
  }

  /** Open or create the project named `name`. */
  project(name: string, options: { description?: string; tags?: string[] } = {}): Project {
    const id = uuid7();
    const dir = join(this.dir, "projects", entitySlug(name, id));
    const record = openRecord(join(dir, "index.md"), "workspace.project", () => ({
      type: "workspace.project",
      id,
      name,
      description: options.description ?? "",
      owner: "",
      tags: options.tags ?? [],
      config: {},
      created_at: now(),
    }), `# ${name}\n${options.description ? `\n${options.description}\n` : ""}`);
    return new Project(this, dir, record.id as string);
  }
}

export class Project extends Host {
  constructor(readonly workspace: Workspace, dir: string, readonly id: string) {
    super(dir);
  }

  get ref(): string {
    return ref({ project: this.id });
  }

  /** Open or create the experiment named `name` (unbound: no molab workflow; executions are written by their owner). */
  experiment(name: string, options: { description?: string; tags?: string[] } = {}): Experiment {
    const id = uuid7();
    const dir = join(this.dir, "experiments", entitySlug(name, id));
    const description = options.description ?? "";
    const tags = options.tags ?? [];
    const created = now();
    const record = openRecord(join(dir, "index.md"), "workspace.experiment", () => ({
      type: "workspace.experiment",
      id,
      name,
      description,
      tags,
      created_at: created,
      revision_id: uuid7(),
      revision: 1,
      revision_created_at: created,
      definition_hash: experimentDefinitionHash({ name, description, tags, parameter_space: {} }),
      parameter_space: {},
      n_replicas: 1,
    }), `# ${name}\n${description ? `\n${description}\n` : ""}`);
    return new Experiment(this, dir, record.id as string, record.revision_id as string);
  }
}

export class Experiment extends Host {
  constructor(readonly project: Project, dir: string, readonly id: string, readonly revisionId: string) {
    super(dir);
  }

  get ref(): string {
    return ref({ project: this.project.id, experiment: this.id });
  }

  /** Open or create the run for one parameter cell. */
  run(parameters: Record<string, JsonValue>, options: { inputs?: string[] } = {}): Run {
    const inputs = options.inputs ?? [];
    const hash = runDefinitionHash(this.revisionId, parameters, inputs);
    const dir = join(this.dir, "runs", runSlug(parameters, hash));
    const record = openRecord(join(dir, "index.md"), "workspace.run", () => ({
      type: "workspace.run",
      id: uuid7(),
      parameters,
      created_at: now(),
      definition_hash: hash,
      experiment_revision_id: this.revisionId,
      inputs,
    }), "");
    return new Run(this, dir, record.id as string);
  }

  /** The runs on disk, by directory name. */
  runs(): Run[] {
    const root = join(this.dir, "runs");
    if (!existsSync(root)) return [];
    const runs: Run[] = [];
    for (const name of readdirSync(root).sort()) {
      const record = readDoc(join(root, name, "index.md"))?.record;
      if (record?.type === "workspace.run" && typeof record.id === "string") runs.push(new Run(this, join(root, name), record.id));
    }
    return runs;
  }
}

/** Execution statuses (`workspace/domain.py`, `ExecutionStatus`). */
export type ExecutionStatus = "queued" | "running" | "finalizing" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type TerminalStatus = "succeeded" | "failed" | "cancelled" | "interrupted";
/** Journal task statuses. */
export type TaskStatus = "pending" | "running" | "completed" | "failed" | "skipped";

/** Options for a new execution. */
export interface ExecutionStart {
  createdBy: AgentRef;
  mode?: "initial" | "rerun" | "resume";
  basedOn?: string;
  /** Free keys for the executor record, e.g. `dsh_session_id`, `plugin`. */
  executor?: Record<string, JsonValue>;
  /** Name shown for the journal. */
  workflowName?: string;
  /** Tasks known up front, listed as pending. */
  tasks?: { id: string; type?: string; config?: Record<string, JsonValue> }[];
}

export class Run extends Host {
  constructor(readonly experiment: Experiment, dir: string, readonly id: string) {
    super(dir);
  }

  get ref(): string {
    return ref({ project: this.experiment.project.id, experiment: this.experiment.id, run: this.id });
  }

  /** The attempts on disk, oldest first. */
  executions(): Execution[] {
    const root = join(this.dir, "executions");
    if (!existsSync(root)) return [];
    return readdirSync(root)
      .map((name) => ({ name, seq: executionSeq(name) }))
      .filter((entry): entry is { name: string; seq: number } => entry.seq !== undefined && existsSync(join(root, entry.name, "execution.json")))
      .sort((a, b) => a.seq - b.seq)
      .map((entry) => new Execution(this, join(root, entry.name)));
  }

  /** The newest attempt, if any. */
  latest(): Execution | undefined {
    return this.executions().at(-1);
  }

  /** Mint the next `eNN` and record it as running. */
  start(options: ExecutionStart): Execution {
    const root = join(this.dir, "executions");
    mkdirSync(root, { recursive: true });
    let seq = Math.max(0, ...readdirSync(root).map((name) => executionSeq(name) ?? 0)) + 1;
    let dir: string;
    for (;;) {
      dir = join(root, executionSlug(seq));
      try {
        mkdirSync(dir);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        seq++;
      }
    }
    const id = executionSlug(seq);
    const created = now();
    writeJsonAtomic(join(dir, "workflow.json"), {
      schema_version: JOURNAL_SCHEMA_VERSION,
      execution_id: id,
      workflow_hash: null,
      workflow_name: options.workflowName ?? null,
      name: options.workflowName ?? null,
      based_on_execution_id: options.basedOn ?? null,
      selected_tasks: null,
      seeded_from: {},
      started_at: created,
      finished_at: null,
      task_configs: (options.tasks ?? []).map((task) => journalTask(task.id, task.type, task.config, created)),
      links: [],
    });
    const record = {
      id,
      seq,
      run_id: this.id,
      project_id: this.experiment.project.id,
      mode: options.mode ?? "initial",
      status: "running",
      created_at: created,
      started_at: created,
      created_by: options.createdBy,
      based_on_execution_id: options.basedOn ?? null,
      executor: { kind: "tack", host: hostname(), pid: process.pid, ...options.executor },
      environment: { host: hostname(), pid: process.pid, platform: platform(), node: process.version },
    };
    writeJsonAtomic(join(dir, "execution.json"), record);
    const execution = new Execution(this, dir);
    execution.heartbeat();
    return execution;
  }
}

function journalTask(id: string, type: string | undefined, config: Record<string, JsonValue> | undefined, queuedAt: string): Record<string, JsonValue> {
  return { task_id: id, task_type: type ?? null, config: config ?? {}, status: "pending", queued_at: queuedAt, started_at: null, finished_at: null, error: null, reason: null };
}

const TERMINAL_TASK = new Set<TaskStatus>(["completed", "failed", "skipped"]);

/** One attempt: its record, its journal, its log and its heartbeat. */
export class Execution {
  readonly id: string;

  constructor(readonly run: Run, readonly dir: string) {
    this.id = basename(dir);
  }

  get ref(): string {
    return ref({ project: this.run.experiment.project.id, experiment: this.run.experiment.id, run: this.run.id, execution: this.id });
  }

  /** The `execution.json` record as it is on disk. */
  record(): Record<string, JsonValue> {
    const record = readJson<Record<string, JsonValue>>(join(this.dir, "execution.json"));
    if (record === undefined) throw new Error(`${this.dir}/execution.json is missing or unreadable`);
    return record;
  }

  get status(): ExecutionStatus {
    return this.record().status as ExecutionStatus;
  }

  get sealed(): boolean {
    return this.record().sealed_at != null;
  }

  journal(): Record<string, JsonValue> & { task_configs: Record<string, JsonValue>[] } {
    const journal = readJson<Record<string, JsonValue> & { task_configs?: Record<string, JsonValue>[] }>(join(this.dir, "workflow.json"));
    return { ...journal, task_configs: journal?.task_configs ?? [] };
  }

  private assertOpen(): void {
    if (this.sealed) throw new Error(`execution ${this.ref} is sealed`);
  }

  /** Add or update one journal task; timestamps follow the status. */
  task(id: string, patch: { status?: TaskStatus; type?: string; error?: string | null; reason?: string | null; config?: Record<string, JsonValue> }): void {
    this.assertOpen();
    const journal = this.journal();
    const stamp = now();
    let task = journal.task_configs.find((item) => item.task_id === id);
    if (task === undefined) {
      task = journalTask(id, patch.type, patch.config, stamp);
      journal.task_configs.push(task);
    }
    if (patch.type !== undefined) task.task_type = patch.type;
    if (patch.config !== undefined) task.config = patch.config;
    if (patch.error !== undefined) task.error = patch.error === null ? null : { message: patch.error };
    if (patch.reason !== undefined) task.reason = patch.reason;
    if (patch.status !== undefined && patch.status !== task.status) {
      task.status = patch.status;
      if (patch.status === "running") {
        task.started_at = stamp;
        task.finished_at = null;
      } else if (TERMINAL_TASK.has(patch.status)) {
        task.started_at ??= stamp;
        task.finished_at = stamp;
      } else {
        task.started_at = null;
        task.finished_at = null;
      }
    }
    writeJsonAtomic(join(this.dir, "workflow.json"), journal);
  }

  /** Append lines to `run.log`. */
  log(text: string): void {
    appendText(join(this.dir, "run.log"), text.endsWith("\n") ? text : `${text}\n`);
  }

  /**
   * Append one scalar sample to the attempt's `metrics.mlp.jsonl`, in molab's
   * record format. `tags.task` names the journal task it belongs to; with
   * `tags.progress_total`, `step` counts that task's completed units and molab
   * draws the task node's progress bar from it.
   */
  scalar(key: string, value: number, step: number, tags: Record<string, JsonValue> = {}): void {
    this.assertOpen();
    if (!Number.isFinite(value) || !Number.isFinite(step)) throw new Error(`metric ${key}: value and step must be finite numbers`);
    appendText(join(this.dir, "metrics.mlp.jsonl"), `${JSON.stringify({ t: "scalar", k: key, s: step, w: now(), v: value, tags })}\n`);
  }

  /** Touch `alive`, molab's liveness signal for an attempt owned elsewhere. */
  heartbeat(): void {
    if (this.sealed) return;
    writeJsonAtomic(join(this.dir, "alive"), { at: now(), host: hostname(), pid: process.pid });
  }

  /** Touch `alive` every `ms` (molab treats 600 s of silence as dead) until the returned stop is called or the attempt is sealed. */
  keepAlive(ms = 60_000): () => void {
    const timer = setInterval(() => {
      try {
        if (this.sealed) clearInterval(timer);
        else this.heartbeat();
      } catch {
        clearInterval(timer);
      }
    }, ms);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Merge free keys into the executor record (e.g. a session id learned after start). */
  annotate(executor: Record<string, JsonValue>): void {
    this.assertOpen();
    const record = this.record();
    record.executor = { ...(record.executor as Record<string, JsonValue>), ...executor };
    writeJsonAtomic(join(this.dir, "execution.json"), record);
  }

  /** Record the terminal status; the attempt is immutable afterwards. */
  seal(status: TerminalStatus, error?: string): void {
    this.assertOpen();
    const stamp = now();
    const journal = this.journal();
    journal.finished_at = stamp;
    writeJsonAtomic(join(this.dir, "workflow.json"), journal);
    const record = this.record();
    record.status = status;
    record.finished_at = stamp;
    record.sealed_at = stamp;
    if (error !== undefined) record.error = { message: error, timestamp: stamp };
    writeJsonAtomic(join(this.dir, "execution.json"), record);
  }

  /** Register a file or directory this attempt produced, as an asset of its experiment. */
  asset(input: AssetInput & { task?: string }): AssetRecord {
    const experiment = this.run.experiment;
    const slot = assetSlug(input.title, basename(this.run.dir));
    return experiment.writeAsset(experiment.dir, slot, input, {
      kind: "execution",
      project_id: experiment.project.id,
      experiment_id: experiment.id,
      run_id: this.run.id,
      execution_id: this.id,
      ...(input.task !== undefined && { task: input.task }),
    });
  }
}
