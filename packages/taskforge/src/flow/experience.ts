/**
 * Stage06 — why a blind round was solved (taskforge_experience).
 *
 * The source of Stages 06 and 07 is the current (or a named) package revision
 * whose Stage04 decision is needs_analysis, or needs_review with a validation
 * fault, bound to the unchanged package, config and service session. `prepare`
 * opens the experience inquiry and writes the agent context; `interview-ready`
 * optionally records an Agent-chosen question plan and its guidance sources;
 * `finalize` requires the finished inquiry that reviewed the card draft and
 * records the experience card, its receipt and the experience index.
 * Behaviour: docs/specs/question-flow/06-07-experience-reconstruct.md.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { directoryDigest, publishedDigest } from "./digest.js";
import { FlowError, bySegments, fileSha256, writeAtomic } from "./files.js";
import { canonicalSha256, fileText } from "./json.js";
import { prepareInquiry, requireInquiry, verifiedJournal } from "./research.js";
import { isObject, type Obj } from "./stage-inputs.js";
import { guidanceRoot } from "../shared/guidance.js";
import { withTaskLock } from "../shared/lock.js";
import { ANALYSIS_THRESHOLD } from "./validation.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GENERIC: Record<string, string> = {
  scientific_quality: "scientific-question-quality.md",
  external_resources: "external-resources.md",
  interview: "research-interview.md",
  review: "review-dialogue.md",
};
const INSTRUCTION = "Read the Stage 06 Skill and applicable question-type guidance. Diagnose the actual solve and scoring evidence before editing the question. Submit summary, evidence, an opaque content object and the three source binding fields to finalize. Only after experience_ready may Stage 07 prepare the revision.";
export const BINDING_KEYS = ["task_id", "question_id", "source_revision", "source_package", "source_package_sha256", "source_decision", "source_decision_sha256", "source_route"] as const;

export function now(): string {
  return new Date().toISOString().replace("Z", "000+00:00");
}

export function readRegularJson(path: string): Obj {
  if (!existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) fail(`missing regular JSON file: ${path}`);
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail(`invalid JSON: ${path}`);
  }
  if (!isObject(value)) fail(`JSON object required: ${path}`);
  return value as Obj;
}

export function genericReferences(): Obj {
  const contracts = join(guidanceRoot(), "contracts");
  return Object.fromEntries(Object.entries(GENERIC).map(([key, file]) => [key, join(contracts, file)]));
}

export function stageSkill(dir: string): { root: string; digest: string } {
  const root = join(guidanceRoot(), dir, "skill");
  return { root, digest: directoryDigest(root) };
}

export interface Source {
  task: string;
  manifest: Obj;
  config: Obj;
  questionType: string;
  binding: Record<(typeof BINDING_KEYS)[number], string>;
  revisionRoot: string;
  packageRoot: string;
  decision: Obj;
}

/** The record of a revision: the current package, or the named one among the initial, current and revision history. */
function packageRecord(manifest: Obj, revision?: string): { root: string; sha256: unknown } {
  if (revision === undefined) {
    const record = manifest.current_package ?? manifest.initial_package;
    if (!isObject(record)) fail("task manifest has no package record");
    return { root: String((record as Obj).root), sha256: (record as Obj).sha256 };
  }
  if (!/^v[1-9]\d*$/.test(revision)) fail("revision must have the form vN");
  const candidates: Obj[] = [];
  for (const key of ["initial_package", "current_package"]) if (isObject(manifest[key])) candidates.push(manifest[key] as Obj);
  if (Array.isArray(manifest.revision_history)) for (const item of manifest.revision_history) if (isObject(item)) candidates.push(item);
  for (const candidate of candidates) {
    const root = candidate.root ?? candidate.package;
    if (typeof root === "string" && basename(dirname(root)) === revision) return { root, sha256: candidate.sha256 };
  }
  return fail(`revision is not recorded in the task manifest: ${revision}`);
}

function hasRegularFile(dir: string): boolean {
  return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isFile() || (entry.isDirectory() && hasRegularFile(join(dir, entry.name))));
}

/** The source of Stages 06/07, checked as the stages require. */
/** The task directory, checked before anything (the lock included) is written there. */
export function existingTask(taskDir: string): string {
  const task = resolve(taskDir);
  if (!existsSync(task) || lstatSync(taskDir).isSymbolicLink() || !statSync(task).isDirectory()) fail(`task directory is missing or invalid: ${task}`);
  return task;
}

export function loadSource(taskDir: string, revision?: string): Source {
  const task = existingTask(taskDir);
  const manifest = readRegularJson(join(task, "inputs", "input-manifest.json"));
  if (manifest.status !== "ready") fail("task manifest must have status=ready");
  const config = readRegularJson(join(task, "inputs", "question-config.json"));
  const execution = config.execution;
  if (!isObject(execution) || typeof execution.question_type !== "string") fail("question config has no question_type");
  const questionId = config.question_id ?? manifest.question_id;
  if (typeof questionId !== "string" || !SAFE.test(questionId)) fail("question_id is not a safe path component");
  const record = packageRecord(manifest, revision);
  if (!new RegExp(`^artifacts/${(questionId as string).replace(/[.]/g, "\\.")}/v[1-9]\\d*/problems$`).test(record.root)) fail(`package root is not a revision package: ${record.root}`);
  const packageRoot = join(task, record.root);
  if (!existsSync(packageRoot) || lstatSync(packageRoot).isSymbolicLink() || !statSync(packageRoot).isDirectory()) fail(`package is missing: ${record.root}`);
  const packageSha256 = publishedDigest(packageRoot, record.sha256);
  if (packageSha256 !== record.sha256) fail("package changed after publication");
  const skill = join(task, "skillbank");
  if (!existsSync(skill) || lstatSync(skill).isSymbolicLink() || !statSync(skill).isDirectory() || !hasRegularFile(skill)) fail("the bound Skill snapshot is missing or empty");
  const revisionRoot = dirname(record.root);
  const decisionRel = `${revisionRoot}/trace/validation/decision.json`;
  const decision = readRegularJson(join(task, decisionRel));
  const service = readRegularJson(join(task, revisionRoot, "trace", "validation", "service", "session-ready.json"));
  const validation = isObject(config.validation) ? config.validation : {};
  if ((validation.workflow ?? "research-loop-v2") !== "research-loop-v2") fail("validation.workflow must be research-loop-v2");
  const threshold = validation.analysis_threshold ?? ANALYSIS_THRESHOLD;
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) fail("validation.analysis_threshold must be finite and within [0,1]");
  if ((validation.hint_enabled ?? false) !== false) fail("research-loop-v2 requires hint_enabled=false");
  let route: string;
  if (decision.action === "needs_review" && decision.validation_fault === true) route = "validation_fault";
  else if (decision.action === "needs_analysis") route = "needs_analysis";
  else return fail("Stage 06 requires a needs_analysis decision or a needs_review validation fault");
  if (route === "needs_analysis" && (typeof decision.score !== "number" || !(decision.score > (threshold as number) && decision.score <= 1))) fail("needs_analysis requires a score above the analysis threshold");
  const configSha256 = canonicalSha256(config);
  if (decision.package_sha256 !== packageSha256) fail("decision is not bound to the current package");
  if (decision.task_config_sha256 !== configSha256) fail("decision is not bound to the current task config; keep the original basis");
  if (service.package_sha256 !== packageSha256 || service.task_config_sha256 !== configSha256) fail("service receipt is not bound to the current package and config");
  if (typeof decision.service_session_id !== "string" || decision.service_session_id === "" || decision.service_session_id !== service.session_id) fail("decision is not bound to the service session");
  const taskId = config.task_id ?? manifest.task_id;
  if (decision.task_id !== taskId || decision.question_id !== questionId) fail("decision belongs to another task or question");
  return {
    task,
    manifest,
    config,
    questionType: (execution as Obj).question_type as string,
    revisionRoot,
    packageRoot,
    decision,
    binding: {
      task_id: taskId as string,
      question_id: questionId as string,
      source_revision: basename(revisionRoot),
      source_package: record.root,
      source_package_sha256: packageSha256,
      source_decision: decisionRel,
      source_decision_sha256: canonicalSha256(decision),
      source_route: route,
    },
  };
}

function inTask(task: string, path: string): string {
  if (isAbsolute(path)) fail(`path must remain inside the task: ${path}`);
  const full = resolve(task, path);
  const rel = relative(task, full);
  if (rel === ".." || rel.startsWith(`..${sep}`)) fail(`path must remain inside the task: ${path}`);
  let current = task;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) fail(`path must not pass through a symlink: ${path}`);
  }
  return full;
}

/** Record an Agent-chosen question plan and open its dialogue record (optional; not a finalize precondition). */
export const interviewReady = (task: string, stage: "experience" | "difficulty", source: Obj, stageSkillDigest: string, planPath: string): Obj =>
  withTaskLock(task, () => openDialogue(task, stage, source, stageSkillDigest, planPath));

function openDialogue(task: string, stage: "experience" | "difficulty", source: Obj, stageSkillDigest: string, planPath: string): Obj {
  const plan = readRegularJson(planPath);
  if (!Array.isArray(plan.questions) || plan.questions.length === 0 || !plan.questions.every((question) => typeof question === "string" && question.trim() !== "")) fail("interview plan requires nonempty questions");
  if (!Array.isArray(plan.guidance_sources) || plan.guidance_sources.length === 0) fail("interview plan requires guidance_sources");
  const sources = (plan.guidance_sources as unknown[]).map((item) => {
    if (!isObject(item) || typeof item.path !== "string") fail("guidance_sources entries need path and sha256");
    const path = (item as Obj).path as string;
    if (path.split("/")[0] !== "skillbank") fail("guidance_sources must come from the task's bound skillbank");
    const full = inTask(task, path);
    if (!existsSync(full) || !lstatSync(full).isFile()) fail(`guidance source is not a regular file: ${path}`);
    const sha256 = fileSha256(full);
    if ((item as Obj).sha256 !== sha256) fail(`stale guidance source: ${path}`);
    return { path, sha256 };
  });
  const normalized = { questions: plan.questions as string[], guidance_sources: sources };
  const planSha256 = canonicalSha256(normalized);
  const planRel = `inputs/${stage}/plans/plan-${planSha256}.json`;
  writeAtomic(join(task, planRel), fileText(normalized));
  const binding = { ...dialogueBasis(task, source, stageSkillDigest), plan: { path: planRel, sha256: planSha256 } };
  const dialoguePath = join(task, "inputs", stage, "dialogue.json");
  if (existsSync(dialoguePath)) {
    const existing = JSON.parse(readFileSync(dialoguePath, "utf8")) as Obj;
    if (canonicalSha256(existing.binding) === canonicalSha256(binding)) return { prepared: true, plan: { path: planRel, sha256: planSha256 }, next: "question" };
    writeAtomic(join(task, "inputs", stage, `dialogue-${canonicalSha256(existing).slice(0, 24)}.json`), fileText(existing));
  }
  writeAtomic(dialoguePath, fileText({ stage, binding, closed: false, questions: normalized.questions.map((question) => ({ question, answer: null })) }));
  return { prepared: true, plan: { path: planRel, sha256: planSha256 }, next: "question" };
}

/** What a dialogue record is bound to: the source, the config, the skill snapshot, the generic guidance, the materials, the stage skill. */
function dialogueBasis(task: string, source: Obj, stageSkillDigest: string): Obj {
  const contracts = join(guidanceRoot(), "contracts");
  const materials = join(task, "inputs", "materials");
  return {
    source,
    question_config_sha256: canonicalSha256(JSON.parse(readFileSync(join(task, "inputs", "question-config.json"), "utf8"))),
    question_skill_sha256: directoryDigest(join(task, "skillbank")),
    generic_guidance_sha256: canonicalSha256(Object.fromEntries(Object.entries(GENERIC).map(([key, file]) => [key, fileSha256(join(contracts, file))]))),
    materials_sha256: existsSync(materials) ? directoryDigest(materials) : null,
    stage_skill_sha256: stageSkillDigest,
  };
}

/** The optional dialogue of a stage: its reference and whether it applies to the current basis. */
export function dialogueReference(task: string, stage: string, source: Obj, stageSkillDigest: string): { state: Obj; reference: Obj } | undefined {
  const path = join(task, "inputs", stage, "dialogue.json");
  if (!existsSync(path)) return undefined;
  const state = JSON.parse(readFileSync(path, "utf8")) as Obj;
  const basis = dialogueBasis(task, source, stageSkillDigest);
  const binding = isObject(state.binding) ? state.binding : {};
  const applies = Object.entries(basis).every(([key, value]) => canonicalSha256(binding[key] ?? null) === canonicalSha256(value));
  return { state, reference: { path: "", sha256: canonicalSha256(state), accepted: state.closed === true, applies_to_current_basis: applies } };
}

function bindingOf(source: Source): Obj {
  return { ...source.binding };
}

/** Stage06 prepare. */
export const experiencePrepare = (taskDir: string, revision?: string): Obj => withTaskLock(existingTask(taskDir), () => prepareCard(taskDir, revision));

function prepareCard(taskDir: string, revision?: string): Obj {
  const source = loadSource(taskDir, revision);
  const research = prepareInquiry(source.task, "experience", bindingOf(source));
  const skill = stageSkill("taskforge_experience");
  const cardRel = `${source.revisionRoot}/trace/experience/card.json`;
  const context = {
    schema_version: 1,
    stage: "experience",
    generic_references: genericReferences(),
    ...source.binding,
    research_process: research,
    question_type: source.questionType,
    interview_plan_required: false,
    stage_skill: skill,
    question_skill: { root: "skillbank" },
    brief: "inputs/brief",
    blind_trace: `${source.revisionRoot}/trace/validation/blind`,
    experience_index: "inputs/experience/index.json",
    card: cardRel,
    instruction: INSTRUCTION,
  };
  writeAtomic(join(source.task, "inputs", "experience", "agent-context.json"), fileText(context));
  return {
    prepared: true,
    context: join(source.task, "inputs", "experience", "agent-context.json"),
    ...source.binding,
    stage_skill: skill,
    card: join(source.task, cardRel),
    next: "use live inquiry to investigate solve evidence, review the experience card, finish and finalize; questions are Agent-selected",
  };
}

/** Stage06 interview-ready. */
export function experienceInterviewReady(taskDir: string, planPath: string, revision?: string): Obj {
  const source = loadSource(taskDir, revision);
  const contextPath = join(source.task, "inputs", "experience", "agent-context.json");
  const context = existsSync(contextPath) ? (JSON.parse(readFileSync(contextPath, "utf8")) as Obj) : {};
  if (!BINDING_KEYS.every((key) => context[key] === source.binding[key])) fail("context changed; prepare first");
  return interviewReady(source.task, "experience", bindingOf(source), stageSkill("taskforge_experience").digest, planPath);
}

/** The reference to a card: id, path, canonical digest, decision digest. */
export function cardReference(card: Obj, path: string): Obj {
  return { card_id: card.card_id, path, sha256: canonicalSha256(card), source_decision_sha256: card.source_decision_sha256 };
}

export function cardId(binding: Obj): string {
  return `experience-${canonicalSha256(binding).slice(0, 24)}`;
}

/** Stage06 finalize. */
export const experienceFinalize = (taskDir: string, cardPath: string, revision?: string): Obj => withTaskLock(existingTask(taskDir), () => finalizeCard(taskDir, cardPath, revision));

function finalizeCard(taskDir: string, cardPath: string, revision?: string): Obj {
  const source = loadSource(taskDir, revision);
  const task = source.task;
  const skill = stageSkill("taskforge_experience");
  const dialogue = dialogueReference(task, "experience", bindingOf(source), skill.digest);
  const contextPath = join(task, "inputs", "experience", "agent-context.json");
  const context = existsSync(contextPath) ? (JSON.parse(readFileSync(contextPath, "utf8")) as unknown) : undefined;
  if (!isObject(context) || !BINDING_KEYS.every((key) => context[key] === source.binding[key])) fail("context is stale; run prepare");
  const receipt = requireInquiry(task, "experience", bindingOf(source), [resolve(cardPath)]);
  const draft = readRegularJson(cardPath);
  for (const key of ["source_revision", "source_package_sha256", "source_decision_sha256"] as const) if (draft[key] !== source.binding[key]) fail(`stale ${key}`);
  if (typeof draft.summary !== "string" || draft.summary.trim() === "") fail("experience card requires a summary");
  if (!isObject(draft.content)) fail("experience card content must be an object");
  if (!Array.isArray(draft.evidence) || draft.evidence.length === 0 || !draft.evidence.every((item) => typeof item === "string" && item.trim() !== "")) fail("experience card requires evidence references");
  const content: Obj = { ...(draft.content as Obj) };
  content.research_process = receipt;
  const traceDir = join(task, source.revisionRoot, "trace", "experience");
  if (dialogue !== undefined) {
    const archive = `${source.revisionRoot}/trace/experience/dialogue-${String(dialogue.reference.sha256).slice(0, 24)}.json`;
    writeAtomic(join(task, archive), fileText(dialogue.state));
    content.dialogue = { ...dialogue.reference, path: archive };
  }
  const cardRel = `${source.revisionRoot}/trace/experience/card.json`;
  const cardFull = join(task, cardRel);
  const binding = bindingOf(source);
  const fresh: Obj = {
    schema_version: 1, stage: "experience", ready: true, signal: "experience_ready", next_stage: "stage07-reconstruction",
    card_id: cardId(binding), ...binding, summary: draft.summary, evidence: draft.evidence, content, stage_skill: skill, created_at: now(),
  };
  let card = fresh;
  if (existsSync(cardFull)) {
    const existing = JSON.parse(readFileSync(cardFull, "utf8")) as Obj;
    if (existing.source_decision_sha256 !== source.binding.source_decision_sha256) {
      writeAtomic(join(traceDir, "history", `card-${String(existing.source_decision_sha256).slice(0, 24)}.json`), fileText(existing));
    } else {
      const comparable = (value: Obj) => canonicalSha256({ ...Object.fromEntries(BINDING_KEYS.map((key) => [key, value[key]])), summary: value.summary, content: value.content, evidence: value.evidence });
      if (comparable(existing) !== comparable(fresh)) fail("a different experience snapshot already exists; review it before replacing historical evidence");
      card = existing;
    }
  }
  writeAtomic(join(task, source.revisionRoot, "trace", "research-process.json"), fileText(verifiedJournal(task)));
  writeAtomic(cardFull, fileText(card));
  const reference = cardReference(card, cardRel);
  writeAtomic(join(task, source.revisionRoot, "changelog", "experience.json"), fileText({
    schema_version: 1, stage: "experience", signal: "experience_ready", ...binding, experience: reference, recorded_at: card.created_at,
  }));
  const index = rebuildIndex(task, String(binding.task_id), String(binding.question_id));
  return { ready: true, signal: "experience_ready", next_stage: "stage07-reconstruction", card: cardFull, index, experience: reference };
}

/** The experience index, rebuilt from every revision's card. */
function rebuildIndex(task: string, taskId: string, questionId: string): string {
  const root = join(task, "artifacts", questionId);
  const revisions = existsSync(root) ? readdirSync(root).filter((name) => /^v[1-9]\d*$/.test(name)) : [];
  const cards = revisions.flatMap((revision) => {
    const path = join(root, revision, "trace", "experience", "card.json");
    if (!existsSync(path)) return [];
    const card = JSON.parse(readFileSync(path, "utf8")) as Obj;
    if (card.task_id !== taskId || card.question_id !== questionId || [card.card_id, card.summary, card.created_at].some((value) => typeof value !== "string" || value.trim() === "") || !isObject(card.content) || !Array.isArray(card.evidence)) fail(`invalid experience card: ${relative(task, path)}`);
    return [{ card_id: card.card_id, path: relative(task, path), sha256: canonicalSha256(card), source_revision: revision, summary: card.summary, created_at: card.created_at }];
  }).sort((a, b) => Number(a.source_revision.slice(1)) - Number(b.source_revision.slice(1)) || bySegments(a.path, b.path));
  const indexPath = join(task, "inputs", "experience", "index.json");
  writeAtomic(indexPath, fileText({ schema_version: 1, task_id: taskId, question_id: questionId, cards }));
  return indexPath;
}

/** Stage06 readiness required by every Stage07 command. */
export function experienceReady(source: Source): Obj {
  const cardRel = `${source.revisionRoot}/trace/experience/card.json`;
  const cardPath = join(source.task, cardRel);
  const receiptPath = join(source.task, source.revisionRoot, "changelog", "experience.json");
  if (!existsSync(cardPath) || !existsSync(receiptPath)) fail(`Stage 06 experience card is required for ${source.binding.source_revision}; run taskforge_experience prepare, diagnose, then finalize before Stage 07`);
  const card = JSON.parse(readFileSync(cardPath, "utf8")) as Obj;
  const ok = card.schema_version === 1 && card.stage === "experience" && card.ready === true && card.signal === "experience_ready" && card.next_stage === "stage07-reconstruction"
    && BINDING_KEYS.every((key) => card[key] === source.binding[key])
    && [card.card_id, card.summary, card.created_at].every((value) => typeof value === "string" && value.trim() !== "")
    && isObject(card.content) && Array.isArray(card.evidence) && card.card_id === cardId(bindingOf(source));
  if (!ok) fail("Stage 06 experience card does not match the current source; finalize Stage 06 again");
  const reference = cardReference(card, cardRel);
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Obj;
  if (canonicalSha256(receipt.experience) !== canonicalSha256(reference) || receipt.signal !== "experience_ready" || !BINDING_KEYS.every((key) => receipt[key] === source.binding[key])) fail("Stage 06 receipt does not match its card; retry Stage 06 finalize");
  return reference;
}
