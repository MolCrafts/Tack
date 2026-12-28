/**
 * Workspace, project, experiment, run and execution, as molab lays them out
 * (molab `AGENTS.md`, "the shape any tool restructuring data into a molab
 * workspace must produce"):
 *
 *     <root>/index.md                                   type: workspace.root
 *     projects/<slug>/index.md                          type: workspace.project
 *       experiments/<slug>/index.md                     type: workspace.experiment
 *         runs/<k=v_…>/index.md                         type: workspace.run
 *           executions/eNN/{execution.json, workflow.json, run.log}
 *
 * A writer here owns the records it creates. Opening an existing entity
 * reads its id and never rewrites its record; molab's derived `index:` block
 * is left to molab (`molab index sync`).
 */
import { type Relation, withRelations } from "./relations.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { hostname, platform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { type AgentRef, type AssetInput, type AssetRecord, writeSlot } from "./assets.js";
import { appendText, peekRecord, readDoc, readJson, writeDoc, writeJsonAtomic } from "./files.js";
import {
  assetSlug,
  entitySlug,
  executionSeq,
  executionSlug,
  experimentDefinitionHash,
  nameHash,
  ref,
  runDefinitionHash,
  runSlug,
  slugify,
  uuid7,
  type JsonValue,
} from "./protocol.js";

const now = (): string => new Date().toISOString();

const ROOT_TYPE = "workspace.root";

/** Whether `dir/index.md` is a molab workspace root. */
export function isWorkspaceRoot(dir: string): boolean {
  return peekRecord(join(dir, "index.md"))?.type === ROOT_TYPE;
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

/** Open a workspace root, writing its `index.md` when the directory has none. An `index.md` that is the project's own is refused, not taken over. */
export function openWorkspace(root: string, options: { name?: string } = {}): Workspace {
  const dir = resolve(root);
  const path = join(dir, "index.md");
  const doc = readDoc(path);
  if (doc?.record.type === ROOT_TYPE && typeof doc.record.id === "string") return new Workspace(dir, doc.record.id);
  if (doc !== undefined && readFileSync(path, "utf8").trim() !== "") {
    throw new Error(doc.record.type === undefined ? `${path} is the project's own file, not a molab workspace record; nothing is written over it. Use another directory as the workspace` : `${path} is a ${String(doc.record.type)} record, not a workspace root`);
  }
  const id = uuid7();
  const name = options.name ?? basename(dir);
  writeDoc(path, { record: { type: ROOT_TYPE, id, name, created_at: now(), targets: [] }, body: `# ${name}\n` });
  return new Workspace(dir, id);
}

/**
 * The directory of the project or experiment named `name` in `container`.
 * Names that give the same slug are different entities: the later one gets a
 * hash of its name added. An entity whose recorded name no longer gives its
 * directory was renamed in molab, which keeps the directory, and is still found
 * by the name it was made with.
 */
export function entityDir(container: string, name: string): string {
  const slug = slugify(name);
  if (slug === "") {
    // Earlier versions named these at random: found by the name they record.
    const known = (existsSync(container) ? readdirSync(container).sort() : []).find((dir) => peekRecord(join(container, dir, "index.md"))?.name === name);
    return join(container, known ?? entitySlug(name, nameHash(name)));
  }
  const dir = join(container, slug);
  const own = `${dir}-${nameHash(name)}`;
  if (existsSync(join(own, "index.md"))) return own;
  const recorded = peekRecord(join(dir, "index.md"))?.name;
  const taken = typeof recorded === "string" && recorded !== name && slugify(recorded) === slug;
  return taken ? own : dir;
}

/** Read an entity's record, or write a new one. Returns the record. */
function openRecord(path: string, type: string, create: () => Record<string, unknown>, body: string): Record<string, unknown> {
  const doc = readDoc(path);
  if (doc !== undefined && doc.record.type !== undefined) {
    if (doc.record.type !== type || typeof doc.record.id !== "string") throw new Error(`${path} is not a ${type} record`);
    return doc.record;
  }
  const record = create();
  writeDoc(path, { record, body });
  return record;
}

/** Options for a knowledge document (molab `docs/en/guide/knowledge.md`). */
export interface KnowledgeInput {
  /** Document class: Note, Observation, Finding, Report, Decision, Milestone, … A Plan is written by `createPlan` and `appendPlan` only. */
  cls: string;
  name: string;
  body: string;
  /** Who wrote it, as molab's `created_by` string. */
  createdBy: string;
  tags?: string[];
  /** Fields the class declares, written into the frontmatter. */
  fields?: Record<string, JsonValue>;
  /** Appended to the final relations list. */
  links?: Relation[];
  /** File name without extension; defaults to the name, slugified with Unicode letters kept. */
  slug?: string;
}

/** Something that hosts knowledge documents and assets. */
abstract class Host {
  constructor(readonly dir: string) {}

  /** Write (or replace) a knowledge document under `knowledges/`. Returns its path. */
  knowledge(input: KnowledgeInput): string {
    if (input.cls === "Plan") throw new Error("a Plan is not rewritten: write it with createPlan and appendPlan");
    const slug = input.slug ?? (slugify(input.name, 120, true) || "note");
    const path = join(this.dir, "knowledges", `${slug}.md`);
    const previous = readDoc(path);
    // A writer may still turn a document of its own into another class: earlier versions of Tack wrote Plans this way.
    if (previous?.record.class === "Plan" && previous.record.created_by !== input.createdBy) throw new Error(`${path} is a Plan; it grows with appendPlan and nothing replaces it`);
    const createdAt = typeof previous?.record.created_at === "string" ? previous.record.created_at : now();
    const body = withRelations(input.body, input.links ?? []);
    writeDoc(path, {
      record: { class: input.cls, name: input.name, created_by: input.createdBy, created_at: createdAt, tags: input.tags ?? [], ...input.fields },
      body,
    });
    return path;
  }

  /** Copy a file or directory in as an imported asset of this host. */
  importAsset(input: AssetInput): AssetRecord {
    return writeSlot(this.dir, assetSlug(input.title), input, { kind: "import", uri: input.uri ?? resolve(input.source) });
  }
}

export class Workspace extends Host {
  constructor(dir: string, readonly id: string) {
    super(dir);
  }

  /** Open or create the project named `name`. */
  project(name: string, options: { description?: string; tags?: string[] } = {}): Project {
    const id = uuid7();
    const dir = entityDir(join(this.dir, "projects"), name);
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
    const dir = entityDir(join(this.dir, "experiments"), name);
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
    return ref({ experiment: this.id });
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
      const record = peekRecord(join(root, name, "index.md"));
      if (record?.type === "workspace.run" && typeof record.id === "string") runs.push(new Run(this, join(root, name), record.id));
    }
    return runs;
  }
}

/** Execution statuses (`workspace/domain.py`, `ExecutionStatus`). */
export type ExecutionStatus = "queued" | "running" | "finalizing" | "succeeded" | "failed" | "cancelled" | "interrupted" | "stopped";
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
    return ref({ experiment: this.experiment.id, run: this.id });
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
      execution_id: id,
      workflow_hash: null,
      workflow_name: options.workflowName ?? null,
      based_on_execution_id: options.basedOn ?? null,
      selected_tasks: null,
      seeded_from: {},
      started_at: created,
      finished_at: null,
      task_configs: (options.tasks ?? []).map((task) => journalTask(task.id, task.type, task.config, created)),
      links: [],
      loops: [],
      parallels: [],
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

/** One attempt: its record, its journal and its log. */
export class Execution {
  readonly id: string;

  constructor(readonly run: Run, readonly dir: string) {
    this.id = basename(dir);
  }

  get ref(): string {
    return ref({ experiment: this.run.experiment.id, run: this.run.id, execution: this.id });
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

  /** Touch the attempt's directory: its time of change is what molab takes for the owner's heartbeat (`workspace/run_heartbeat.py`). */
  heartbeat(): void {
    if (this.sealed) return;
    const at = new Date();
    utimesSync(this.dir, at, at);
  }

  /** Beat every `ms` (molab treats 600 s of silence as dead) until the returned stop is called, the attempt is sealed or its directory is gone. */
  keepAlive(ms = 60_000): () => void {
    const timer = setInterval(() => {
      try {
        if (!existsSync(this.dir) || this.sealed) clearInterval(timer);
        else this.heartbeat();
      } catch {
        // A full or absent disk may be back by the next beat; one missed beat does not end the attempt.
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
    this.assertOpen();
    const experiment = this.run.experiment;
    const slot = assetSlug(input.title, basename(this.run.dir));
    return writeSlot(experiment.dir, slot, input, {
      kind: "execution",
      project_id: experiment.project.id,
      experiment_id: experiment.id,
      run_id: this.run.id,
      execution_id: this.id,
      ...(input.task !== undefined && { task: input.task }),
    });
  }
}
