/**
 * Stage02 — scientific research and design brief (taskforge_brief).
 *
 * `prepare` checks Stage01 readiness, opens the stage's live inquiry and writes
 * the agent context (`inputs/brief/agent-context.json`); `finalize` requires
 * the finished inquiry that reviewed the actual brief, copies the brief into
 * `inputs/brief/` and records it in the input manifest. Behaviour:
 * docs/specs/question-flow/01-02-intake-brief.md.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { FlowError, fileSha256, writeAtomic } from "./files.js";
import { Real, canonicalSha256, fileText } from "./json.js";
import { inside, prepareInquiry, requireInquiry } from "./research.js";
import { checkCitations, checkedSources } from "./sources.js";
import { isObject, type Obj, readyTask, skillDigest } from "./stage-inputs.js";
import { guidanceRoot } from "../shared/guidance.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};

const INSTRUCTION = "Read stage_contract, shared scientific_quality guidance, the bound Skill, sources and user request. Before defining the technical task, explain the research setting in the existing Brief for a scientifically literate reader unfamiliar with this specialty: the object, practical setting, desired outcome, obstacle and the part this question addresses. Investigate gaps through Agent-selected live questions; choose relevant questions for the available material. Describe the intended reader-facing question and its reading structure in the Brief, not only implementation decisions. The main controller selects questions and research methods, dispatches each question to a persistent answering agent, waits for its actual completed response, then reviews and follows up. Question banks are suggestions, not a required sequence. For live-inquiry tasks, record each question, use research dispatch/bind/complete for actual host turns and evidence, then review the returned answer and decide follow-up or sufficiency. Self-authored answer records do not satisfy this process. Finish the live process against the actual Brief before handoff. Questions and follow-up counts are Agent-selected; retrospective Q&A is not this process. Cite source passages. Specify the smallest meaningful input size, the scoring contract for empty, baseline and reference runs, and the time and CPU limits. Preserve source conditions, explicit user constraints, actual execution evidence and unresolved scientific limits; never claim prior acceptance covers changed inputs. Legacy records remain readable.";

function readObject(path: string): Obj | undefined {
  if (!existsSync(path) || !statSync(path).isFile()) return undefined;
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  return isObject(value) ? value : undefined;
}

/** The brief question banks the bound skillbank suggests. */
function questionBanks(task: string): Obj[] {
  const manifest = readObject(join(task, "skillbank", "manifest.json"));
  const entries = manifest?.entries;
  if (!Array.isArray(entries) || entries.length === 0) fail("skillbank manifest has no entries");
  const banks: Obj[] = [];
  for (const entry of entries as Obj[]) {
    if (typeof entry.stored !== "string") fail("skillbank entry has no stored path");
    const bundle = readObject(join(task, entry.stored as string, "MANIFEST.json"));
    const stages = bundle?.stages;
    const brief = isObject(stages) ? stages.brief : undefined;
    const bank = isObject(brief) ? brief.questions : undefined;
    if (typeof bank !== "string") continue;
    const path = `${entry.stored as string}/${bank}`;
    const questions = JSON.parse(readFileSync(join(task, path), "utf8")) as unknown;
    if (!Array.isArray(questions) || questions.length === 0 || !questions.every((question) => typeof question === "string" && question.trim() !== "")) fail(`question bank ${path} must be a non-empty list of questions`);
    banks.push({ path, questions: questions as string[], sha256: fileSha256(join(task, path)) });
  }
  return banks;
}

function inquiryInputs(config: Obj): Obj {
  return { materials: config.materials, brief: config.brief };
}

/** Stage02 prepare. */
export function briefPrepare(taskDir: string): Obj {
  const { task, manifest, config, questionType } = readyTask(taskDir);
  const sources = checkedSources(task, config);
  const research = prepareInquiry(task, "brief", inquiryInputs(config));
  const contracts = join(guidanceRoot(), "contracts");
  const execution = config.execution as Obj;
  const brief = isObject(config.brief) ? config.brief : {};
  const context = {
    schema_version: 1,
    stage: "brief",
    research_process: research,
    generic_references: {
      scientific_quality: join(contracts, "scientific-question-quality.md"),
      external_resources: join(contracts, "external-resources.md"),
      interview: join(contracts, "research-interview.md"),
      review: join(contracts, "review-dialogue.md"),
    },
    stage_contract: join(contracts, "stage02.md"),
    conversation_contract: join(contracts, "native-dialogue.md"),
    execution_contract: join(contracts, "native-dialogue.md"),
    suggested_question_banks: questionBanks(task),
    task_id: config.task_id ?? manifest.task_id,
    question_id: config.question_id ?? manifest.question_id,
    question_type: questionType,
    profile: execution.profile ?? "default",
    brief_mode: brief.mode ?? "agent",
    validation: config.validation,
    requirements: config.requirements,
    materials: ((config.materials as Obj[]) ?? []).map((material) => material.stored),
    skill_root: "skillbank",
    skill_digest: skillDigest(task),
    citation_sources: sources.map((entry) => ({ ...entry, path: "inputs/source-text/" + entry.text })),
    instruction: INSTRUCTION + (sources.length ? " In QuestionDesignBrief.json include a nonempty evidence array. Each entry has source (the text alias from citation_sources), quote (exact passage from its path, retaining whitespace), and finding (what it supports). Check quotes before the final review." : ""),
  };
  const path = join(task, "inputs", "brief", "agent-context.json");
  writeAtomic(path, fileText(context));
  return {
    context: path,
    next: "read the bound Skill; conduct and display live inquiry, review the actual Brief, then finalize",
    prepared: true,
    question_type: questionType,
    skill_digest: skillDigest(task),
    skill_root: join(task, "skillbank"),
    task_dir: task,
  };
}

/** Stage02 finalize. */
export function briefFinalize(taskDir: string, briefJson: string, briefMarkdown: string): Obj {
  const { task, manifest, config, questionType } = readyTask(taskDir);
  for (const path of [briefJson, briefMarkdown]) if (!existsSync(path) || !statSync(path).isFile()) fail(`brief file must exist: ${path}`);
  const jsonPath = inside(task, resolve(briefJson));
  const markdownPath = inside(task, resolve(briefMarkdown));
  const receipt = requireInquiry(task, "brief", inquiryInputs(config), [jsonPath, markdownPath]);
  const content = JSON.parse(readFileSync(jsonPath, "utf8")) as unknown;
  if (!isObject(content)) fail("QuestionDesignBrief.json must be an object");
  if ((content as Obj).question_type !== questionType) fail("QuestionDesignBrief.json question_type must match the task question_type");
  const citations = checkCitations(task, checkedSources(task, config), (content as Obj).evidence);
  const targetJson = join(task, "inputs", "brief", "QuestionDesignBrief.json");
  const targetMarkdown = join(task, "inputs", "brief", "QuestionDesignBrief.md");
  mkdirSync(join(task, "inputs", "brief"), { recursive: true });
  if (resolve(jsonPath) !== targetJson) copyFileSync(jsonPath, targetJson);
  if (resolve(markdownPath) !== targetMarkdown) copyFileSync(markdownPath, targetMarkdown);
  const next: Obj = { ...manifest };
  delete next.manifest_sha256;
  next.brief = {
    json: "inputs/brief/QuestionDesignBrief.json",
    json_sha256: fileSha256(targetJson),
    markdown: "inputs/brief/QuestionDesignBrief.md",
    markdown_sha256: fileSha256(targetMarkdown),
    research_process: receipt,
    ...(citations && { citations_sha256: canonicalSha256(citations) }),
  };
  next.skill = { digest: skillDigest(task), loaded_for_stage: "brief", root: "skillbank" };
  next.updated_at = new Date().toISOString().replace("Z", "000+00:00");
  if (isObject(next.validation) && typeof next.validation.analysis_threshold === "number") next.validation = { ...next.validation, analysis_threshold: new Real(next.validation.analysis_threshold) };
  next.manifest_sha256 = canonicalSha256(next);
  const manifestPath = join(task, "inputs", "input-manifest.json");
  writeAtomic(manifestPath, fileText(next));
  return { citations, brief_json: targetJson, brief_markdown: targetMarkdown, manifest: manifestPath, question_type: questionType, ready: true, task_dir: task };
}
