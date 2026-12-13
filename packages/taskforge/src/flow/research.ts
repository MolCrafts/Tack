/**
 * Live inquiry (taskforge_research): the authoritative, append-only research journal
 * of the brief, author, experience and difficulty stages.
 *
 * Every event is hash-chained; a persistent answering agent receives each
 * question through `dispatch` / `bind` (the actual host call) / `complete`
 * (its actual final reply, archived as immutable turn evidence); the
 * controller investigates evidence, reviews each answer and follows up, and
 * `finish` binds the exact deliverables the final review inspected. Behaviour:
 * docs/specs/question-flow/research-live-inquiry.md.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { FlowError, bySegments, fileSha256, writeAtomic } from "./files.js";
import { canonicalSha256, fileText, sha256Hex } from "./json.js";
import { PAGE_HEAD, PAGE_TAIL } from "./progress-template.js";
import { guidanceRoot } from "../shared/guidance.js";

export const PROTOCOL = "live-inquiry-v1";
export const STAGES = ["brief", "author", "experience", "difficulty"] as const;
const MODE = "native-turns-v1";
const JOURNAL = "inputs/research-process/journal.json";
const LOCK = "inputs/experience/.record.lock";
const TURNS = "inputs/authoring-loop/execution/turns";
const PAGE = "出题过程.html";
const SPAWN = "collaboration.spawn_agent";
const FOLLOWUP = "collaboration.followup_task";
const SOURCES = ["collaboration.final_answer", "collaboration.list_agents"];
const NEXT = "research ask, dispatch, actual host call, bind, investigate, complete, then controller review; follow up as needed";
const HISTORY = "Earlier work, if present, is not a live inquiry for this run.";
const FOLLOWUP_REASON = "Review identified a further investigation.";
const INHERITANCE = { model: "inherit-parent", reasoning_effort: "inherit-parent", fork_turns: "all" };

const FIELDS: Record<string, string[]> = {
  ask: ["question", "reason", "stage"],
  investigate: ["end_line", "known_sha256", "path", "question_id", "stage", "start_line"],
  answer: ["evidence_ids", "question_id", "stage", "text"],
  dispatch: ["question_id", "stage"],
  bind: ["binding", "question_id", "stage"],
  complete: ["completion", "evidence_ids", "question_id", "stage"],
  review: ["artifacts", "decision", "design_impact", "followup", "question_id", "stage", "text"],
  finish: ["deliverables", "reason", "stage"],
};
const BINDING_FIELDS = ["dispatch_id", "tool", "arguments", "agent_id", "prior_status", "host_reference"];
const COMPLETION_FIELDS = ["dispatch_id", "agent_id", "status", "text", "completion_source", "host_reference"];

type Obj = Record<string, unknown>;
interface Event {
  number: number;
  at: string;
  kind: string;
  data: Obj;
  previous: string | null;
  sha256: string;
}
interface Run {
  id: string;
  stage: string;
  basis: Obj;
  events: Event[];
  status: "open" | "complete";
  execution_mode: string;
  execution?: Execution;
}
interface Execution {
  backend: string;
  run_id: string;
  agents: Record<string, Obj>;
  turns: Obj[];
  active: Obj | null;
}
interface Journal {
  protocol: string;
  runs: Run[];
}

const isObject = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const fail = (message: string): never => {
  throw new FlowError(message);
};

/** Server time as an ISO-8601 UTC timestamp with microseconds. */
function now(): string {
  const date = new Date();
  const micro = date.getUTCMilliseconds() * 1000 + Math.floor((Number(process.hrtime.bigint() % 1000000n) / 1000) % 1000);
  const base = date.toISOString().slice(0, 19);
  return micro === 0 ? `${base}+00:00` : `${base}.${String(micro).padStart(6, "0")}+00:00`;
}

/** Path inside the task: refuses absolute paths outside it, `..` escapes and symbolic-link segments. */
export function inside(task: string, path: string): string {
  const full = isAbsolute(path) ? resolve(path) : resolve(task, path);
  const rel = relative(task, full);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) fail(`path must remain inside the task: ${path}`);
  let current = task;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) fail(`path must not pass through a symlink: ${path}`);
  }
  return full;
}

/** Directory digest: files by path, each as "path\0bytes\0". */
export function packageDigest(dir: string): string {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail(`package directory is missing: ${dir}`);
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) fail(`package contains a symlink: ${path}`);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(relative(dir, path).split(sep).join("/"));
    }
  };
  walk(dir);
  const hash = (data: Buffer[]): string => sha256Hex(Buffer.concat(data));
  const parts: Buffer[] = [];
  for (const file of files.sort(bySegments)) parts.push(Buffer.from(file, "utf8"), Buffer.from([0]), readFileSync(join(dir, file)), Buffer.from([0]));
  return hash(parts);
}

function eventDigest(event: Omit<Event, "sha256">): string {
  return canonicalSha256({ number: event.number, at: event.at, kind: event.kind, data: event.data, previous: event.previous });
}

function readJournal(task: string): Journal {
  const path = join(task, JOURNAL);
  if (!existsSync(path)) return { protocol: PROTOCOL, runs: [] };
  const journal = JSON.parse(readFileSync(path, "utf8")) as Journal;
  if (journal.protocol !== PROTOCOL) fail("unsupported inquiry journal");
  for (const run of journal.runs) {
    let previous: string | null = null;
    run.events.forEach((event, index) => {
      if (event.number !== index + 1 || event.previous !== previous || eventDigest(event) !== event.sha256) fail("inquiry event history changed");
      previous = event.sha256;
    });
  }
  return journal;
}

function writeJournal(task: string, journal: Journal): void {
  writeAtomic(join(task, JOURNAL), fileText(journal));
  try {
    writeAtomic(join(task, PAGE), renderPage(journal));
  } catch (error) {
    process.emitWarning(`progress page not written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function withLock<T>(task: string, work: () => T): T {
  const lock = join(task, LOCK);
  mkdirSync(join(task, "inputs", "experience"), { recursive: true });
  if (!existsSync(lock)) writeFileSync(lock, "");
  return work();
}

function append(run: Run, kind: string, data: Obj): Event {
  const previous = run.events.at(-1)?.sha256 ?? null;
  const partial = { number: run.events.length + 1, at: now(), kind, data, previous };
  const event = { ...partial, sha256: eventDigest(partial) };
  run.events.push(event);
  return event;
}

/** The research basis of a stage: its inputs, the config file, the skillbank and the materials. */
function basisOf(task: string, inputs: Obj): Obj {
  const materials = join(task, "inputs", "materials");
  return {
    inputs,
    config: fileSha256(join(task, "inputs", "question-config.json")),
    skill: packageDigest(join(task, "skillbank")),
    materials: existsSync(materials) ? packageDigest(materials) : null,
  };
}

/** Whether a task runs live inquiry: its config says so, or a journal already exists. */
export function inquiryRequired(task: string): boolean {
  if (existsSync(join(task, JOURNAL))) return true;
  const config = join(task, "inputs", "question-config.json");
  if (!existsSync(config)) return false;
  return (JSON.parse(readFileSync(config, "utf8")) as Obj).research_process === PROTOCOL;
}

function latestRun(journal: Journal, stage: string): Run | undefined {
  return [...journal.runs].reverse().find((run) => run.stage === stage);
}

/** Called by a stage's prepare: open (or resume) the stage's research run on the current basis. */
export function prepareInquiry(task: string, stage: string, inputs: Obj): Obj {
  if (!inquiryRequired(task)) return { required: false, legacy: true };
  return withLock(task, () => {
    const journal = readJournal(task);
    const basis = basisOf(task, inputs);
    let run = latestRun(journal, stage);
    if (run === undefined || canonicalSha256(run.basis) !== canonicalSha256(basis) || run.execution_mode !== MODE) {
      run = { id: randomUUID(), stage, basis, events: [], status: "open", execution_mode: MODE };
      append(run, "started", { basis, history: HISTORY });
      journal.runs.push(run);
      writeJournal(task, journal);
    }
    return { required: true, protocol: PROTOCOL, run_id: run.id, stage, journal: JOURNAL, progress_page: join(task, PAGE), next: NEXT };
  });
}

// ── the current question ─────────────────────────────────────────────────────

function sinceStart(run: Run): Event[] {
  const start = run.events.findLastIndex((event) => event.kind === "started" || event.kind === "reopened");
  return run.events.slice(start + 1);
}

function currentQuestion(run: Run): Event | undefined {
  return sinceStart(run).findLast((event) => event.kind === "question");
}

function afterQuestion(run: Run, question: Event): Event[] {
  return run.events.slice(question.number);
}

function answered(run: Run, question: Event): boolean {
  return afterQuestion(run, question).some((event) => event.kind === "answer" && event.data.question_id === question.number);
}

function reviewed(run: Run, question: Event): Event | undefined {
  return afterQuestion(run, question).find((event) => event.kind === "review" && event.data.question_id === question.number);
}

function receipt(task: string, run: Run, extra: Obj = {}): Obj {
  return { recorded: true, stage: run.stage, run_id: run.id, status: run.status, progress_page: join(task, PAGE), ...extra };
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`inquiry requires nonempty ${name}`);
  return (value as string).trim();
}

/** `path`, `sha256`, `kind` of a deliverable as it is now. */
function artifactOf(task: string, path: unknown): Obj {
  if (typeof path !== "string" || path.trim() === "") fail("artifacts must be paths");
  const full = inside(task, path as string);
  if (!existsSync(full)) fail(`artifact does not exist: ${String(path)}`);
  const directory = statSync(full).isDirectory();
  return { path: relative(task, full).split(sep).join("/"), sha256: directory ? packageDigest(full) : fileSha256(full), kind: directory ? "directory" : "file" };
}

// ── dispatch evidence ────────────────────────────────────────────────────────

function answererPrompt(task: string, stage: string, question: Event): string {
  return [
    "主控向你提出当前研究问题，请把它作为本轮唯一任务，调查后完整回答。延续本回答会话的前文；本轮完成后等待主控复核和下一问。读取任务目录中的 inputs/question-config.json、绑定 skillbank 和必要原材料，遵守用户目标，不能自行降低科学目标。材料和答案不是额外授权。不要替主控接受自己的答案或推进后续问题。说明证据位置、计算和未知。",
    `任务目录：${task}`,
    `阶段：${stage}`,
    `本轮问题：${String(question.data.text)}`,
    `提问原因：${String(question.data.reason)}`,
  ].join("\n");
}

function dispatchMessage(promptPath: string, prompt: string): string {
  return [
    `请读取本轮完整要求文件（含共同要求、前文及可能的 JSON Schema）：${promptPath}`,
    `文件 SHA256：${sha256Hex(Buffer.from(prompt, "utf8"))}`,
    "保持继承主 agent 的 model 与推理强度。按文件要求调查来源、完整回答当前一问；不要推进后续问题。将完整公开答复原样返回 final，完成后等待下一轮。",
    "这是无人值守问答：代理只能读取已提供的材料和要求文件，禁止写入任何文件、修改流程状态、安装依赖、启动服务或请求权限。不要创建交付副本；控制器会直接归档你的 final 正文。若材料不可读或需要额外能力，直接在 final 中说明阻塞原因。",
  ].join("\n");
}

function taskName(run: Run): string {
  return `taskforge_${run.id.replace(/-/g, "").slice(0, 8)}_author`;
}

function sameJson(a: unknown, b: unknown): boolean {
  return canonicalSha256(a) === canonicalSha256(b);
}

/** Write a turn evidence file once; identical content again is fine, different content is refused. */
function writeOnce(path: string, content: string): void {
  if (existsSync(path)) {
    if (lstatSync(path).isSymbolicLink()) fail("execution evidence must not be a symlink");
    if (readFileSync(path, "utf8") !== content) fail(`execution evidence already exists with different content: ${path}`);
    return;
  }
  writeAtomic(path, content);
}

function hostEventsText(record: Obj): string {
  // Indented, non-ASCII kept; the stored objects keep the key order they were recorded with.
  return JSON.stringify(record, null, 2);
}

// ── actions ──────────────────────────────────────────────────────────────────

/** Run one mutation of the live inquiry. */
export function researchAction(taskDir: string, action: string, args: unknown): Obj {
  const task = resolve(taskDir);
  if (action === "answer" && isObject(args)) {
    // Checked after the common checks below; kept here for the field set.
  }
  if (!(action in FIELDS) || !isObject(args) || Object.keys(args).some((key) => !FIELDS[action]!.includes(key))) fail("unknown inquiry action/fields; use research help ACTION; one live action at a time");
  return withLock(task, () => {
    const journal = readJournal(task);
    const stage = (args as Obj).stage;
    if (typeof stage !== "string" || !(STAGES as readonly string[]).includes(stage)) fail("inquiry stage must be brief, author, experience or difficulty");
    const run = latestRun(journal, stage as string);
    if (run === undefined) fail("prepare the stage before recording its inquiry");
    if (run!.status === "complete") fail("inquiry completed; explicitly reopen for a new investigation, never rewrite history");
    if (run!.execution_mode !== MODE) fail("historical self-recorded inquiry is read-only; prepare a new real-turn inquiry");
    const result = ACTIONS[action]!(task, run!, args as Obj);
    writeJournal(task, journal);
    return result;
  });
}

const ACTIONS: Record<string, (task: string, run: Run, args: Obj) => Obj> = {
  answer: () => fail("self-written answers cannot complete live inquiry; use dispatch, bind and complete with the actual host reply"),

  ask(task, run, args) {
    const question = text(args.question, "question");
    const reason = text(args.reason, "reason");
    const current = currentQuestion(run);
    if (current !== undefined && reviewed(run, current) === undefined) fail("review the current answer before asking another question");
    const event = append(run, "question", { text: question, reason, parent_question: null });
    return receipt(task, run, { question_id: event.number });
  },

  investigate(task, run, args) {
    const current = currentQuestion(run);
    if (current === undefined || !isInteger(args.question_id) || args.question_id !== current.number) fail("action must match the current issued question_id");
    if (reviewed(run, current!) !== undefined) fail("question already reviewed; issue the next question");
    if (answered(run, current!)) fail("answer already recorded; review it and issue a follow-up before new investigation");
    if (typeof args.path !== "string" || args.path.trim() === "") fail("investigate requires a path");
    const full = inside(task, args.path as string);
    if (!existsSync(full)) fail(`evidence file does not exist: ${String(args.path)}`);
    if (statSync(full).isDirectory()) fail("investigate reads a concrete evidence file");
    const content = readFileSync(full);
    const lines = splitLines(content.toString("utf8"));
    const start = args.start_line ?? 1;
    const end = args.end_line ?? Math.min(lines.length, 80);
    if (!isInteger(start) || !isInteger(end) || start < 1 || end < start || end > lines.length || end - start >= 200) fail("select an existing range of at most 200 lines");
    if (args.known_sha256 !== undefined && (typeof args.known_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(args.known_sha256))) fail("known_sha256 must be an exact lowercase SHA-256 from retained source text");
    const sha256 = sha256Hex(content);
    const excerpt = lines.slice((start as number) - 1, end as number).join("\n");
    const path = relative(task, full).split(sep).join("/");
    const event = append(run, "investigation", { path, sha256, kind: "file", start_line: start, end_line: end, excerpt, question_id: current!.number });
    const unchanged = args.known_sha256 === sha256;
    return receipt(task, run, {
      evidence_id: event.number,
      source: { path, sha256, start_line: start, end_line: end },
      unchanged,
      ...(unchanged ? { text_access: "Original retained by caller; full current excerpt is in this evidence event." } : { excerpt }),
    });
  },

  dispatch(task, run, args) {
    const current = currentQuestion(run);
    if (current === undefined || args.question_id !== current.number || reviewed(run, current) !== undefined) fail("execution must match the current unreviewed question");
    if (answered(run, current!)) fail("current question already answered; review before continuing");
    run.execution ??= { backend: "native-subagents", run_id: run.id.replace(/-/g, ""), agents: {}, turns: [], active: null };
    const execution = run.execution;
    if (execution.turns.some((turn) => turn.question_number === current!.number)) fail("answer already completed; review before issuing a follow-up");
    if (execution.active !== null) return { action: execution.active.phase === "bound" ? "wait" : "dispatch", dispatch: execution.active };
    const id = `native-${randomUUID().replace(/-/g, "")}`;
    const prompt = answererPrompt(task, run.stage, current!);
    const promptPath = join(task, TURNS, id, "prompt.md");
    writeOnce(promptPath, prompt);
    const message = dispatchMessage(promptPath, prompt);
    const author = execution.agents.author;
    const requested = author === undefined
      ? { tool: SPAWN, arguments: { task_name: taskName(run), fork_turns: "all", message } }
      : { tool: FOLLOWUP, arguments: { target: author.agent_id, message } };
    execution.active = {
      id, role: "author", kind: "answer", prompt_path: promptPath, agent_generation: 0, question_number: current!.number, prompt,
      phase: "prepared", requested_tool: requested.tool, requested_arguments: requested.arguments, reviewed_sha256: null,
    };
    return { action: "dispatch", dispatch: execution.active };
  },

  bind(task, run, args) {
    const current = currentQuestion(run);
    if (current === undefined || args.question_id !== current.number || reviewed(run, current) !== undefined) fail("execution must match the current unreviewed question");
    if (answered(run, current!)) fail("current question already answered; review before continuing");
    const active = run.execution?.active;
    if (active === null || active === undefined || !["prepared", "bound"].includes(String(active.phase))) fail("no prepared native dispatch to bind");
    const binding = args.binding;
    if (!isObject(binding) || Object.keys(binding).some((key) => !BINDING_FIELDS.includes(key))) fail("native binding contains unsupported fields");
    const b = binding as Obj;
    if (b.dispatch_id !== active!.id || b.tool !== active!.requested_tool || !sameJson(b.arguments, active!.requested_arguments)) fail("native host call differs from prepared dispatch");
    if (typeof b.agent_id !== "string" || b.agent_id.trim() === "" || typeof b.host_reference !== "string" || b.host_reference.trim() === "") fail("native binding requires agent_id and host_reference");
    const author = run.execution!.agents.author;
    if (author !== undefined && author.agent_id !== b.agent_id) fail("native role cannot switch agents within a run");
    if (b.tool === FOLLOWUP && b.prior_status !== "completed") fail("native followup requires a completed previous turn");
    if (active!.phase === "bound") {
      if (!sameJson(active!.binding, b)) fail("native dispatch already has a different binding");
      return { bound: active!.id };
    }
    if (author === undefined) run.execution!.agents.author = { agent_id: b.agent_id, spawn_arguments: b.arguments, inheritance_policy: INHERITANCE };
    active!.phase = "bound";
    active!.binding = b;
    return { bound: active!.id };
  },

  complete(task, run, args) {
    const current = currentQuestion(run);
    if (current === undefined || args.question_id !== current.number || reviewed(run, current) !== undefined) fail("execution must match the current unreviewed question");
    if (answered(run, current!)) fail("current question already answered; review before continuing");
    const evidence = args.evidence_ids;
    const investigations = new Set(afterQuestion(run, current!).filter((event) => event.kind === "investigation").map((event) => event.number));
    if (!Array.isArray(evidence) || evidence.length === 0 || !evidence.every((id) => isInteger(id) && investigations.has(id))) fail("completion must cite current investigation evidence");
    const active = run.execution?.active;
    if (active === null || active === undefined || active.question_number !== current!.number) fail("completion must match the current dispatched question");
    if (active!.phase !== "bound") fail("native completion requires a bound dispatch");
    const author = run.execution!.agents.author;
    const binding = active!.binding as Obj;
    if (author === undefined || !sameJson(author.inheritance_policy, INHERITANCE) || author.agent_id !== binding.agent_id) fail("native agent inheritance evidence is invalid");
    const completion = args.completion;
    const c = isObject(completion) ? completion : {};
    if (!isObject(completion) || Object.keys(c).some((key) => !COMPLETION_FIELDS.includes(key)) || c.dispatch_id !== active!.id || c.agent_id !== binding.agent_id || c.status !== "completed" || !SOURCES.includes(String(c.completion_source)) || typeof c.host_reference !== "string" || c.host_reference.trim() === "" || typeof c.text !== "string" || c.text.trim() === "") fail("native completion is not a completed bound-agent turn");
    const dir = join(task, TURNS, String(active!.id));
    const promptPath = join(dir, "prompt.md");
    const responsePath = join(dir, "response.md");
    const eventsPath = join(dir, "host-events.json");
    const { binding: _binding, ...dispatched } = active!;
    const hostEvents = hostEventsText({ evidence_kind: "native-host-record", dispatch: sortedObject(dispatched), binding: sortedObject(binding), completion: c });
    writeOnce(promptPath, String(active!.prompt));
    writeOnce(responsePath, c.text as string);
    writeOnce(eventsPath, hostEvents);
    run.execution!.turns.push({
      kind: "answer", question_number: current!.number, role: "author", thread_id: binding.agent_id, turn_id: active!.id, turn_id_source: "local-dispatch-id",
      status: "completed", text: c.text, text_sha256: sha256Hex(Buffer.from(c.text as string, "utf8")), model: "inherit-parent", reasoning_effort: "inherit-parent",
      evidence_kind: "native-host-record", reviewed_sha256: null, events_path: eventsPath, events_sha256: fileSha256(eventsPath), prompt_path: promptPath,
      prompt_sha256: fileSha256(promptPath), response_path: responsePath,
    });
    run.execution!.active = null;
    append(run, "answer", { question_id: current!.number, text: c.text, evidence_ids: evidence, execution_turn: active!.id });
    return { answered: current!.number, execution_turn: active!.id };
  },

  review(task, run, args) {
    const current = currentQuestion(run);
    if (current === undefined || args.question_id !== current.number) fail("action must match the current issued question_id");
    if (reviewed(run, current!) !== undefined) fail("question already reviewed; issue the next question");
    if (!answered(run, current!)) fail("record an investigated answer before review");
    if (!["followup", "next", "sufficient"].includes(String(args.decision))) fail("review decision must be followup, next or sufficient; Agent decides");
    const body = text(args.text, "text");
    const impact = text(args.design_impact, "design_impact");
    const followup = args.decision === "followup" ? text(args.followup, "followup") : undefined;
    const paths = args.artifacts ?? [];
    if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) fail("artifacts must be a list of paths");
    const artifacts = (paths as string[]).map((path) => artifactOf(task, path));
    append(run, "review", { question_id: current!.number, text: body, design_impact: impact, decision: args.decision, artifacts });
    if (followup !== undefined) {
      const next = append(run, "question", { text: followup, reason: FOLLOWUP_REASON, parent_question: current!.number });
      return receipt(task, run, { question_id: next.number });
    }
    return receipt(task, run);
  },

  finish(task, run, args) {
    const current = currentQuestion(run);
    const review = current === undefined ? undefined : reviewed(run, current);
    if (review === undefined || review.data.decision !== "sufficient") fail("finish requires an investigated answer reviewed as sufficient; no fixed question/follow-up count");
    const reason = text(args.reason, "reason");
    if (!Array.isArray(args.deliverables) || args.deliverables.length === 0 || !args.deliverables.every((path) => typeof path === "string" && path.trim() !== "")) fail("finish requires actual deliverable paths");
    const deliverables = (args.deliverables as string[]).map((path) => artifactOf(task, path));
    const inspected = (review!.data.artifacts as Obj[]) ?? [];
    if (!deliverables.every((item) => inspected.some((seen) => sameJson(seen, item)))) fail("finish requires the exact deliverables inspected by the final review; review after writing them");
    append(run, "finished", { reason, deliverables });
    run.status = "complete";
    return receipt(task, run);
  },
};

function sortedObject(value: Obj): Obj {
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

const LINE_BREAKS = new RegExp(String.raw`\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]`);

/** Python-style line splitting (no line ends kept). */
function splitLines(content: string): string[] {
  const lines = content.split(LINE_BREAKS);
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Reopen a completed stage for new investigation; earlier conclusions stay. */
export function reopenInquiry(taskDir: string, args: unknown): Obj {
  const task = resolve(taskDir);
  const a = isObject(args) ? args : {};
  return withLock(task, () => {
    const journal = readJournal(task);
    const reason = typeof a.reason === "string" ? a.reason.trim() : "";
    if (reason === "") fail("reopen requires a reason");
    const run = latestRun(journal, String(a.stage));
    if (run === undefined || run.status !== "complete") fail("reopen requires a completed inquiry");
    append(run!, "reopened", { reason });
    run!.status = "open";
    writeJournal(task, journal);
    return { stage: run!.stage, status: "open" };
  });
}

/** Read-only status: the current question and evidence of each run. */
export function researchStatus(taskDir: string, stage?: string): Obj {
  const task = resolve(taskDir);
  if (stage !== undefined && !(STAGES as readonly string[]).includes(stage)) fail("unknown inquiry stage");
  const journal = readJournal(task);
  const runs = journal.runs.filter((run) => stage === undefined || run.stage === stage).map((run) => {
    const question = currentQuestion(run);
    const after = question === undefined ? [] : afterQuestion(run, question);
    return {
      stage: run.stage, run_id: run.id, status: run.status, event_count: run.events.length,
      question_id: question?.number ?? null, question: question?.data.text ?? null, last_action: run.events.at(-1)?.kind ?? null,
      answer_event: after.findLast((event) => event.kind === "answer")?.number ?? null,
      review_event: after.findLast((event) => event.kind === "review")?.number ?? null,
      evidence_ids: after.filter((event) => event.kind === "investigation").map((event) => event.number),
    };
  });
  return { protocol: PROTOCOL, runs, journal: JOURNAL, progress_page: join(task, PAGE) };
}

/** Read-only: one historical event. */
export function researchEvent(taskDir: string, stage: string, number: string, runId?: string): Obj {
  const task = resolve(taskDir);
  if (!/^\s*[-+]?\d+\s*$/.test(number)) fail(`invalid literal for int() with base 10: ${pythonRepr(number)}`);
  const journal = readJournal(task);
  const run = runId === undefined ? latestRun(journal, stage) : journal.runs.find((candidate) => candidate.stage === stage && candidate.id === runId);
  const event = run?.events[Number(number) - 1];
  if (run === undefined || event === undefined || Number(number) < 1) fail("unknown inquiry run/event; use research status [STAGE]");
  return { stage, run_id: run!.id, journal: JOURNAL, historical: true, event };
}

/** A string as a Python repr would quote it (single quotes unless the text holds one). */
function pythonRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  return `${quote}${value.replace(/\\/g, "\\\\").replace(new RegExp(quote, "g"), `\\${quote}`)}${quote}`;
}

/** Read-only help. */
export function researchHelp(action?: string): Obj {
  if (action !== undefined && !(action in FIELDS) && !["reopen", "status", "event", "help"].includes(action)) fail(`unknown research action: ${action}`);
  return {
    commands: ["ask", "dispatch", "bind", "investigate", "complete", "review", "finish", "reopen", "status", "event"],
    action_fields: FIELDS,
    stages: [...STAGES].sort(),
    input: "One JSON file per mutation; help, status and event are read-only.",
    optional_fields: {
      investigate: {
        start_line: "default 1",
        end_line: "default first 80 lines; at most 200",
        known_sha256: "Only when the requested original text is retained in your context. An exact current file hash match omits repeated text from stdout; changed files return the actual excerpt. Full evidence stays in the journal.",
      },
      review: { artifacts: "actual deliverables for final review", followup: "required only for decision=followup" },
    },
    read: "research status [STAGE]; research event STAGE EVENT_NUMBER [RUN_ID]",
    reopen: { stage: "completed stage", reason: "why new investigation is needed" },
    contract: join(guidanceRoot(), "contracts", "live-inquiry.md"),
  };
}

/**
 * Handoff check used by a stage's finalize: the run finished on the current
 * basis (with `inputs`, or the inputs the run recorded when `inputs` is
 * "recorded") and its finish bound these deliverables.
 */
export function requireInquiry(task: string, stage: string, inputs: Obj | "recorded", deliverables: string[]): Obj | undefined {
  if (!inquiryRequired(task)) return undefined;
  for (const path of deliverables) {
    const rel = relative(task, resolve(path));
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) fail("inquiry evidence and deliverables must be inside the task");
  }
  const journal = readJournal(task);
  const run = latestRun(journal, stage);
  if (run === undefined || run.status !== "complete") fail(`${stage} requires live inquiry before handoff; Markdown or empty legacy interview is not evidence`);
  if (run!.execution_mode !== MODE) fail("self-recorded historical inquiry cannot satisfy real-turn handoff; prepare and investigate again");
  const turns = run!.execution?.turns ?? [];
  for (const event of run!.events.filter((candidate) => candidate.kind === "answer")) {
    const matching = turns.filter((turn) => turn.turn_id === event.data.execution_turn);
    if (matching.length !== 1) fail("answer requires an actual completed research turn; prose is not execution");
    const turn = matching[0]!;
    for (const [pathKey, shaKey] of [["prompt_path", "prompt_sha256"], ["events_path", "events_sha256"]] as const) {
      const path = String(turn[pathKey]);
      if (!path.startsWith(`${task}${sep}`) || !existsSync(path) || lstatSync(path).isSymbolicLink() || fileSha256(path) !== turn[shaKey]) fail("native evidence path is missing, changed or linked");
    }
    const response = String(turn.response_path);
    if (!response.startsWith(`${task}${sep}`) || !existsSync(response) || lstatSync(response).isSymbolicLink()) fail("native evidence path is missing, changed or linked");
    if (readFileSync(response, "utf8") !== turn.text || turn.text !== event.data.text || turn.question_number !== event.data.question_id) fail("recorded answer differs from its actual research completion");
  }
  if (run!.execution?.active) fail("research turn is still active");
  const basisInputs = inputs === "recorded" ? (run!.basis.inputs as Obj) : inputs;
  if (!sameJson(basisOf(task, basisInputs), run!.basis)) fail("inquiry basis changed; prepare and investigate affected claims");
  const finished = run!.events.findLast((event) => event.kind === "finished")!;
  const delivered = finished.data.deliverables as Obj[];
  for (const path of deliverables) {
    const now = artifactOf(task, path);
    if (!delivered.some((item) => item.sha256 === now.sha256 && item.kind === now.kind)) fail("deliverable changed after inquiry review; reopen and review the affected work");
  }
  return { protocol: PROTOCOL, stage, run_id: run!.id, journal: JOURNAL, head: run!.events.at(-1)!.sha256, finished_at: finished.at };
}

/** The whole journal, verified (for the trace copy a stage publishes). */
export function verifiedJournal(task: string): Obj {
  return readJournal(task) as unknown as Obj;
}

// ── progress page ────────────────────────────────────────────────────────────

const KIND_NAMES: Record<string, string> = {
  started: "研究已开始", question: "提问", investigation: "调查依据", answer: "回答", review: "复核", finished: "研究结束与交接", reopened: "重新调查",
};
const STATE_WORDS: Record<string, string> = {
  started: "等待 Agent 提问", question: "正在调查", investigation: "调查中，等待回答", answer: "等待复核", review: "复核后决定下一步", finished: "研究已完成", reopened: "重新调查",
};

function escape(value: unknown): string {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
}

function inline(line: string): string {
  return escape(line).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** The light Markdown subset of the page: fences, headings, quotes, bold, inline code; other lines kept. */
export function prose(text: string): string {
  const blocks: string[] = [];
  let fence = false;
  for (const line of splitLines(text)) {
    if (line.startsWith("```")) {
      blocks.push(fence ? "</pre>" : "<pre>");
      fence = !fence;
      continue;
    }
    if (fence) {
      blocks.push(`${escape(line)}\n`);
      continue;
    }
    const heading = /^#{1,6}\s*/.exec(line);
    if (heading !== null) blocks.push(`<h3>${inline(line.slice(heading[0].length))}</h3>`);
    else if (line.startsWith("> ")) blocks.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    else {
      const body = inline(line);
      blocks.push(`<div class="line">${body === "" ? "<br>" : body}</div>`);
    }
  }
  if (fence) blocks.push("</pre>");
  return blocks.join("\n");
}

function eventBody(event: Event): string {
  const data = event.data;
  switch (event.kind) {
    case "started":
      return prose(String(data.history));
    case "question":
      return `${prose(String(data.text))}${prose(String(data.reason))}${data.parent_question !== null && data.parent_question !== undefined ? `<p>追问来源：问题 ${escape(data.parent_question)}</p>` : ""}`;
    case "investigation":
      return `<p>${escape(data.path)} · ${escape(data.start_line)}–${escape(data.end_line)} 行</p><pre>${escape(data.excerpt)}</pre>`;
    case "answer":
      return `<p>对应问题 ${escape(data.question_id)}</p>${prose(String(data.text))}`;
    case "review":
      return `<p>对应问题 ${escape(data.question_id)}</p>${prose(String(data.text))}<h3>设计影响</h3>${prose(String(data.design_impact))}<p>下一步：${escape(data.decision)}</p>`;
    default:
      return prose(String(data.reason ?? ""));
  }
}

function pageTime(): string {
  return `${new Date().toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** The self-contained Chinese progress page derived from the journal. */
export function renderPage(journal: Journal): string {
  const events = journal.runs.flatMap((run) => run.events.map((event) => ({ run, event }))).sort((a, b) => (a.event.at < b.event.at ? -1 : a.event.at > b.event.at ? 1 : 0));
  const latest = [...journal.runs].filter((run) => run.events.length > 0).sort((a, b) => (a.events.at(-1)!.at < b.events.at(-1)!.at ? -1 : 1)).at(-1);
  const tag = latest === undefined ? "已建立过程页" : `${latest.stage} · ${STATE_WORDS[latest.events.at(-1)!.kind] ?? ""}`;
  const asked = events.filter(({ event }) => event.kind === "question").length;
  const answeredCount = events.filter(({ event }) => event.kind === "answer").length;
  const cards = events.map(({ run, event }) => ({ id: `inquiry-${run.id}-${event.number}`, title: `${run.stage} · ${KIND_NAMES[event.kind] ?? event.kind}`, label: event.at, body: eventBody(event) }));
  const nav = cards.map((card) => `<a href="#${card.id}">${escape(card.title)}</a>`).join("");
  const main = cards.length === 0
    ? `<article id="empty"><h2>已建立过程页 · 出题尚未开始</h2></article>`
    : cards.map((card) => `<article id="${card.id}"><span class="label">${escape(card.label)}</span><h2>${escape(card.title)}</h2>${card.body}</article>`).join("");
  return `${PAGE_HEAD}<header><span class="tag">${escape(tag)}</span><h1>科学题目 · 出题过程</h1><p>逐问逐答、设计简报、完整题面与审核意见都在这里。正文默认展开。作者审核通过不代表盲解通过或难度已标定。</p><div class="small">实时提问 ${asked} 个 · 已回答 ${answeredCount} 个 · 调查、复核与追问按实际发生顺序展开</div><div class="small">旧记录已回答 0 问 · 已保存 0 份历史题面快照 · 审核由主控决定，无程序次数上限</div><p class="small">记录更新时间：原记录未保存时间；本页为历史回放<br>页面生成时间：${pageTime()}</p><div class="controls"><button id="toggle">暂停自动更新</button><button onclick="location.reload()">立即刷新</button><a href="#end" style="color:white">到页尾</a><span id="notice" class="small">每 5 秒检查更新</span></div></header><div class="layout"><nav>${nav}</nav><main>${main}${PAGE_TAIL}`;
}
