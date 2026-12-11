/**
 * TaskFoundry's agent-facing guidance, copied verbatim into this package
 * (`guidance/taskfoundry/`, see its PROVENANCE.md): the question-type
 * skillbanks, the stage skills, the shared contracts and the question-type
 * design skill. Nothing here rewrites that text; this module only finds it,
 * binds a task to one question type (as TaskFoundry's Stage01 copies the bound
 * skillbank into the task) and reads the fixed review questions from it.
 */
import { cpSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** The verbatim TaskFoundry guidance shipped with the plugin. */
export function guidanceRoot(): string {
  const override = process.env.TACK_QUESTION_GUIDANCE_DIR;
  if (override !== undefined && override !== "" && existsSync(override)) return override;
  // src/shared/ and lib/ both sit below the package root.
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth++) {
    const candidate = join(dir, "guidance", "flow");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("the plugin's guidance/flow directory is missing");
}

export interface SkillBundle {
  question_type: string;
  bundle_id: string;
  revision: string;
  /** Directory of the bundle inside the guidance tree. */
  dir: string;
}

/** The question types the shipped skillbank defines (the version shipped per type). */
export function skillBundles(root = guidanceRoot()): SkillBundle[] {
  const bank = join(root, "skillbank");
  const bundles: SkillBundle[] = [];
  for (const teacher of readdirSync(bank)) {
    const versions = readdirSync(join(bank, teacher)).filter((name) => existsSync(join(bank, teacher, name, "MANIFEST.json")));
    for (const version of versions) {
      const manifest = JSON.parse(readFileSync(join(bank, teacher, version, "MANIFEST.json"), "utf8")) as { question_type: string; bundle_id: string; revision: string };
      bundles.push({ question_type: manifest.question_type, bundle_id: manifest.bundle_id, revision: manifest.revision, dir: join(bank, teacher, version) });
    }
  }
  return bundles;
}

/** The bundle a question type binds to: the newest shipped revision of that type. */
export function bundleFor(questionType: string, root = guidanceRoot()): SkillBundle {
  const matching = skillBundles(root).filter((bundle) => bundle.question_type === questionType);
  if (matching.length === 0) throw new Error(`no skillbank for question type ${questionType}; known: ${[...new Set(skillBundles(root).map((bundle) => bundle.question_type))].join(", ")}`);
  return matching.sort((a, b) => Number(b.revision.replace(/\D/g, "")) - Number(a.revision.replace(/\D/g, "")))[0]!;
}

function digestDir(dir: string): string {
  const hash = createHash("sha256");
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else hash.update(relative(dir, full)).update("\0").update(readFileSync(full)).update("\0");
    }
  };
  walk(dir);
  return hash.digest("hex");
}

/** Copy the type's skillbank into `<task>/skillbank/` (as TaskFoundry Stage01 does); returns the binding to record. */
export function bindSkill(task: string, questionType: string): { question_type: string; bundle_id: string; revision: string; root: string; sha256: string } {
  const bundle = bundleFor(questionType);
  const target = join(task, "skillbank");
  if (existsSync(target)) throw new Error(`${relative(task, target)} already exists: the task is bound to a question type`);
  cpSync(bundle.dir, target, { recursive: true });
  return { question_type: questionType, bundle_id: bundle.bundle_id, revision: bundle.revision, root: "skillbank", sha256: digestDir(target) };
}

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

/**
 * The fixed questions of a review, from TaskFoundry's own files: the
 * whole-package and whole-question reviews use `contracts/review-questions.json`;
 * success analysis (Stage06) and reconstruction (Stage07) use the bound type's
 * questions when it has them, else the stage's; the per-round blind process
 * review uses Stage06's questions.
 */
export function reviewQuestions(kind: string, task?: string, root = guidanceRoot()): string[] {
  const typed = (name: string): string | undefined => {
    const path = task === undefined ? undefined : join(task, "skillbank", "questions", `${name}.json`);
    return path !== undefined && existsSync(path) ? path : undefined;
  };
  switch (kind) {
    case "package":
    case "whole_question":
      return json<string[]>(join(root, "contracts", "review-questions.json"));
    case "success":
      return json<string[]>(typed("experience") ?? join(root, "q_experience", "skill", "questions.json"));
    case "reconstruction":
      return json<string[]>(typed("reconstruction") ?? join(root, "q_reconstruct", "skill", "questions.json"));
    case "blind_process":
      return json<string[]>(join(root, "q_experience", "skill", "questions.json"));
    default:
      throw new Error(`kind must be one of package, whole_question, success, reconstruction, blind_process`);
  }
}
