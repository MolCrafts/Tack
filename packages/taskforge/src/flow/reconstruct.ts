/**
 * Stage07 — scientific reconstruction of the next revision (taskforge_reconstruct).
 *
 * Requires the Stage06 experience card of the current revision vN. `prepare`
 * opens the difficulty inquiry and writes the agent context; `interview-ready`
 * optionally records a question plan; `finalize` requires the finished
 * inquiry that reviewed the candidate package and the design receipt, checks
 * the candidate (required paths, resource.json, changed bytes), publishes it
 * as vN+1, records the design and revision, and switches the manifest's
 * current package. Behaviour: docs/specs/question-flow/06-07-experience-reconstruct.md.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { dropCaches, stagePackageDigest } from "./digest.js";
import { FlowError, fileSha256, writeAtomic } from "./files.js";
import { Real, canonicalSha256, fileText } from "./json.js";
import { prepareInquiry, requireInquiry, verifiedJournal } from "./research.js";
import { checkResourceJson, checkRunContract } from "./author.js";
import { dialogueReference, existingTask, experienceReady, genericReferences, interviewReady, loadSource, now, readRegularJson, stageSkill, type Source } from "./experience.js";
import { isObject, type Obj } from "./stage-inputs.js";
import { configuredPlan } from "./validation.js";
import { withTaskLock } from "../shared/lock.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};
const INSTRUCTION = "Read the recorded Stage 06 experience card first, then the Stage 07 Skill, the bound question-type entry and current reconstruction guidance, the Brief, the current package, and the completed blind evidence. Design a source-grounded scientific reconstruction using main-agent-selected methods, rebuilding the research problem, bottleneck, task and evaluation meaning. Generate the revised package at an external path and a design receipt, then call finalize. Do not create high, medium, or low variants in this stage.";
const FILES = ["instruction.md", "task.toml", "environment/resources.yaml", "environment/resource.json", "tests/test.sh"];
const DIRECTORIES = ["environment", "tests"];
const ORDER = ["instruction.md", "task.toml", "environment", "environment/resources.yaml", "environment/resource.json", "tests", "tests/test.sh"];
const KEPT = ["instruction_ch.md", "instruction_en.md", "VALIDATION_CONTRACT.json"];

export function target(source: Source): { revision: string; root: string } {
  const current = basename(source.revisionRoot);
  if (!/^v[1-9]\d*$/.test(current)) fail(`current revision is not vN: ${current}`);
  const version = Number(current.slice(1)) + 1;
  const plan = configuredPlan(source.config);
  // Before the revision is written: its rounds could never run.
  if (plan && version > plan.max_versions) fail(`the validation plan allows ${plan.max_versions} versions; ask the user with taskforge_decide before going further`);
  const revision = `v${version}`;
  return { revision, root: `${dirname(source.revisionRoot)}/${revision}` };
}

function inquiryInputs(source: Source, experience: Obj): Obj {
  return { package_sha256: source.binding.source_package_sha256, experience };
}

/** Stage07 prepare. */
export const reconstructPrepare = (taskDir: string): Obj => withTaskLock(existingTask(taskDir), () => prepareRevision(taskDir));

function prepareRevision(taskDir: string): Obj {
  const source = loadSource(taskDir);
  const experience = experienceReady(source);
  const next = target(source);
  const research = prepareInquiry(source.task, "difficulty", inquiryInputs(source, experience));
  const skill = stageSkill("taskforge_reconstruct");
  const execution = source.config.execution as Obj;
  const context = {
    schema_version: 1,
    stage: "difficulty",
    research_process: research,
    generic_references: genericReferences(),
    interview_plan_required: false,
    question_skill: { root: "skillbank" },
    task_id: source.binding.task_id,
    question_id: source.binding.question_id,
    question_type: source.questionType,
    profile: execution.profile ?? "default",
    source_package: source.binding.source_package,
    source_package_sha256: source.binding.source_package_sha256,
    source_revision: source.binding.source_revision,
    target_revision: next.revision,
    target_package: `${next.root}/problems`,
    stage_skill: skill,
    source_decision: source.binding.source_decision,
    difficulty_trace_root: `${next.root}/trace/difficulty`,
    experience,
    instruction: INSTRUCTION,
  };
  const contextPath = join(source.task, "inputs", "difficulty", "agent-context.json");
  writeAtomic(contextPath, fileText(context));
  return {
    prepared: true,
    task_dir: source.task,
    context: contextPath,
    source_package_sha256: source.binding.source_package_sha256,
    source_revision: source.binding.source_revision,
    target_revision: next.revision,
    target_package: `${next.root}/problems`,
    stage_skill_root: skill.root,
    stage_skill_digest: skill.digest,
    next: "live inquiry: question the old design, investigate, review and follow up; finish against revised package and design, then finalize",
  };
}

function difficultySource(source: Source, experience: Obj): Obj {
  return { package_sha256: source.binding.source_package_sha256, experience };
}

/** Stage07 interview-ready. */
export function reconstructInterviewReady(taskDir: string, planPath: string): Obj {
  const source = loadSource(taskDir);
  const experience = experienceReady(source);
  const contextPath = join(source.task, "inputs", "difficulty", "agent-context.json");
  const context = existsSync(contextPath) && lstatSync(contextPath).isFile() ? (JSON.parse(readFileSync(contextPath, "utf8")) as Obj) : {};
  if (context.source_package_sha256 !== source.binding.source_package_sha256 || canonicalSha256(context.experience ?? null) !== canonicalSha256(experience)) fail("context changed; prepare first");
  return interviewReady(source.task, "difficulty", difficultySource(source, experience), stageSkill("taskforge_reconstruct").digest, planPath);
}

function checkCandidate(candidate: string, sourcePackage: string): void {
  const required = [...ORDER, ...KEPT.filter((path) => existsSync(join(sourcePackage, path)))];
  for (const path of required) {
    const full = join(candidate, path);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink()) fail(`candidate package is missing required path: ${path}`);
    if (DIRECTORIES.includes(path) ? !statSync(full).isDirectory() : !statSync(full).isFile()) fail(`candidate package path has the wrong type: ${path}`);
  }
  void FILES;
  checkResourceJson(candidate);
}

/** Stage07 finalize. */
export const reconstructFinalize = (taskDir: string, packageDir: string, designPath: string): Obj => withTaskLock(existingTask(taskDir), () => finalizeRevision(taskDir, packageDir, designPath));

function finalizeRevision(taskDir: string, packageDir: string, designPath: string): Obj {
  const source = loadSource(taskDir);
  const experience = experienceReady(source);
  const task = source.task;
  const skill = stageSkill("taskforge_reconstruct");
  const dialogue = dialogueReference(task, "difficulty", difficultySource(source, experience), skill.digest);
  const contextPath = join(task, "inputs", "difficulty", "agent-context.json");
  const context = existsSync(contextPath) && lstatSync(contextPath).isFile() ? (JSON.parse(readFileSync(contextPath, "utf8")) as unknown) : undefined;
  if (!isObject(context) || context.source_package_sha256 !== source.binding.source_package_sha256 || canonicalSha256(context.experience ?? null) !== canonicalSha256(experience)) fail("context is stale; run prepare after recording Stage 06 experience");
  const candidate = resolve(packageDir);
  if (!existsSync(candidate) || lstatSync(packageDir).isSymbolicLink() || !statSync(candidate).isDirectory()) fail(`candidate package must be an existing directory: ${candidate}`);
  checkCandidate(candidate, source.packageRoot);
  checkRunContract(task, candidate, source.config);
  const receipt = requireInquiry(task, "difficulty", inquiryInputs(source, experience), [candidate, resolve(designPath)]);
  const candidateSha256 = stagePackageDigest(candidate);
  if (candidateSha256 === stagePackageDigest(source.packageRoot)) fail("a revision must change the package bytes");
  const design = readRegularJson(designPath);
  if (typeof design.summary !== "string" || design.summary.trim() === "") fail("design receipt requires a summary");
  const next = target(source);
  const destination = join(task, next.root, "problems");
  if (existsSync(destination)) fail(`target revision already exists: ${next.root}/problems; keep its evidence before preparing another revision`);
  const rel = relative(candidate, destination);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) fail("candidate package and target overlap");
  mkdirSync(dirname(destination), { recursive: true });
  const staging = join(dirname(destination), `.staging-${process.pid}-${Date.now()}`);
  try {
    cpSync(candidate, staging, { recursive: true, preserveTimestamps: true });
    dropCaches(staging);
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const packageSha256 = stagePackageDigest(destination);
  if (packageSha256 !== candidateSha256) fail("copied package differs from the candidate");
  const designRecord: Obj = { ...design };
  designRecord.research_process = receipt;
  if (dialogue !== undefined) {
    const archive = `${next.root}/trace/difficulty/dialogue.json`;
    writeAtomic(join(task, archive), fileText(dialogue.state));
    designRecord.dialogue = { ...dialogue.reference, path: archive };
  }
  const designRel = `${next.root}/trace/difficulty/design.json`;
  writeAtomic(join(task, designRel), fileText({
    schema_version: 1, stage: "difficulty", task_id: source.binding.task_id, question_id: source.binding.question_id,
    source_package_sha256: source.binding.source_package_sha256, candidate_package_sha256: candidateSha256,
    source_decision_sha256: source.binding.source_decision_sha256, source_design_sha256: fileSha256(designPath),
    experience, design: designRecord, recorded_at: now(),
  }));
  const revision = {
    schema_version: 1, stage: "difficulty", action: "difficulty_ready", task_id: source.binding.task_id, question_id: source.binding.question_id,
    source_revision: source.binding.source_revision, revision: next.revision, source_package: source.binding.source_package,
    source_package_sha256: source.binding.source_package_sha256, package: `${next.root}/problems`, package_sha256: packageSha256,
    design: designRel, experience, stage_skill: skill, next_stage: "stage04-blind", recorded_at: now(),
  };
  writeAtomic(join(task, next.root, "changelog", "difficulty.json"), fileText(revision));
  writeAtomic(join(task, next.root, "trace", "difficulty", "revision.json"), fileText(revision));
  writeAtomic(join(task, next.root, "trace", "research-process.json"), fileText(verifiedJournal(task)));
  const manifest: Obj = { ...source.manifest };
  delete manifest.manifest_sha256;
  manifest.current_package = {
    root: `${next.root}/problems`, sha256: packageSha256, revision: next.revision,
    parent: { root: source.binding.source_package, sha256: source.binding.source_package_sha256 },
    difficulty: { design: designRel, stage_skill: skill.digest },
  };
  const history = Array.isArray(manifest.revision_history) ? manifest.revision_history : [];
  manifest.revision_history = [...history, { revision: next.revision, package: `${next.root}/problems`, sha256: packageSha256, parent_sha256: source.binding.source_package_sha256, reason: source.binding.source_route }];
  manifest.updated_at = now();
  if (isObject(manifest.validation) && typeof manifest.validation.analysis_threshold === "number") manifest.validation = { ...manifest.validation, analysis_threshold: new Real(manifest.validation.analysis_threshold) };
  manifest.manifest_sha256 = canonicalSha256(manifest);
  writeAtomic(join(task, "inputs", "input-manifest.json"), fileText(manifest));
  return { ready: true, signal: "difficulty_ready", next_stage: "stage04-blind", task_dir: task, package: destination, package_sha256: packageSha256, revision: next.revision, design: join(task, designRel) };
}
