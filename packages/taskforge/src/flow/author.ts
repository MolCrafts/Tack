/**
 * Stage03 — the initial question package (taskforge_author).
 *
 * `prepare` checks the Stage01 inputs and the finalized brief, opens the
 * author stage's live inquiry and writes `inputs/author/agent-context.json`;
 * `finalize` requires the finished author inquiry that reviewed the actual
 * package, checks the package's required paths, `environment/resource.json`
 * and the `task.toml` run contract, copies the package to
 * `artifacts/<question_id>/v1/problems/`, keeps the journal as trace and
 * records `initial_package` in the input manifest. Behaviour:
 * docs/specs/question-flow/03-author.md.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { dropCaches, stagePackageDigest } from "./digest.js";
import { FlowError, fileSha256, writeAtomic } from "./files.js";
import { Real, canonicalSha256, fileText } from "./json.js";
import { prepareInquiry, requireInquiry, verifiedJournal } from "./research.js";
import { briefFiles, isObject, readyTask, skillDigest, type Obj } from "./stage-inputs.js";
import { verifiedBriefCitations } from "./sources.js";
import { TERMINAL, configuredPlan, verifierCases } from "./validation.js";
import { readJson } from "../shared/task.js";
import { guidanceRoot } from "../shared/guidance.js";

const fail = (message: string): never => {
  throw new FlowError(message);
};

export const REQUIRED_PATHS = ["instruction.md", "task.toml", "environment", "environment/resources.yaml", "environment/resource.json", "tests", "tests/test.sh"];
export const REQUIRED_DIRECTORIES = ["environment", "tests"];
const RESOURCE_FIELDS = ["name", "source", "usage", "conditions", "access"];
const INSTRUCTION = "Read the stage Skill, shared quality requirements, bound question-type definition, Brief and sources. Deliver a complete standalone scientific package with consistent resources and evaluation. Write for a scientifically literate reader unfamiliar with this specialty, following the shared background guidance: develop the Brief research setting into an understandable statement and explain necessary terms on first use, while preserving scientific difficulty and solver freedom. The main agent chooses investigation, reproduction, reference solutions and review methods according to the user request and Skill. Live inquiry is required for new tasks: ask, investigate, answer and review in order, deciding follow-ups from the evidence. Final review must inspect the actual package; finish with its path. Legacy dialogue tools are optional aids; follow the configured validation controls. For repeats, author the smallest useful instance with a reproducible build/Dockerfile, digest-pinned image, private solution/baseline.sh and solution/solve.sh. Use progressively larger inputs only when smaller ones fail scientific checks. Keep the verifier and answers outside the public environment. Explain changes to research claims and preserve truthful evidence. Structural ready is not scientific acceptance.";

function stageSkill(): { root: string; digest: string } {
  const root = join(guidanceRoot(), "taskforge_author", "skill");
  return { root, digest: stagePackageDigest(root) };
}

function commonSpecs(): Obj {
  const root = join(guidanceRoot(), "taskforge_author", "skill");
  const spec = (name: string) => ({ path: join(root, name), sha256: fileSha256(join(root, name)) });
  return { instruction: spec("instruction-authoring-standard-v1.md"), artifact: spec("artifact-contract-v1.md") };
}

function briefInputs(task: string): Obj {
  const { json, markdown } = briefFiles(task);
  return { brief_json: fileSha256(json), brief_markdown: fileSha256(markdown) };
}

/** Stage01 readiness and the finalized brief, with the brief stage's inquiry handed off. */
function checkedTask(taskDir: string) {
  const ready = readyTask(taskDir);
  const brief = briefFiles(ready.task);
  verifiedBriefCitations(ready.task, ready.manifest, ready.config);
  requireInquiry(ready.task, "brief", "recorded", [brief.json, brief.markdown]);
  return { ...ready, brief };
}

function sourcePackage(task: string, config: Obj): Obj | null {
  const execution = config.execution as Obj;
  if (execution.mode !== "validate-only") return null;
  const source = config.source_package;
  if (!isObject(source) || typeof source.stored !== "string") fail("validate-only task has no source package handoff");
  const stored = join(task, (source as Obj).stored as string);
  if (!existsSync(stored) || lstatSync(stored).isSymbolicLink() || !statSync(stored).isDirectory()) fail(`validate-only source package snapshot is missing: ${stored}`);
  return { path: (source as Obj).stored, source: (source as Obj).source ?? null, sha256: stagePackageDigest(stored), immutable_snapshot: true };
}

/** Stage03 prepare. */
export function authorPrepare(taskDir: string): Obj {
  const { task, manifest, config, questionType, questionId } = checkedTask(taskDir);
  const source = sourcePackage(task, config);
  const research = prepareInquiry(task, "author", briefInputs(task));
  const skill = stageSkill();
  const specs = commonSpecs();
  const contracts = join(guidanceRoot(), "contracts");
  const execution = config.execution as Obj;
  const digest = skillDigest(task);
  const destination = `artifacts/${questionId}/v1/problems`;
  const context = {
    schema_version: 1,
    stage: "author",
    generic_references: {
      scientific_quality: join(contracts, "scientific-question-quality.md"),
      external_resources: join(contracts, "external-resources.md"),
      interview: join(contracts, "research-interview.md"),
      review: join(contracts, "review-dialogue.md"),
    },
    task_id: config.task_id ?? manifest.task_id ?? null,
    question_id: questionId,
    question_type: questionType,
    profile: execution.profile ?? "default",
    brief: { json: "inputs/brief/QuestionDesignBrief.json", markdown: "inputs/brief/QuestionDesignBrief.md" },
    materials: (Array.isArray(config.materials) ? config.materials : []).filter((item): item is Obj => isObject(item) && typeof item.stored === "string").map((item) => item.stored),
    source_package: source,
    skill_root: "skillbank",
    skill_digest: digest,
    question_skill: { root: "skillbank", digest },
    stage_skill: skill,
    common_specs: specs,
    authoring_focus: { background: { required: true, same_instruction_file: true, source_grounded: true, must_not_contain: ["answer mapping", "method recommendation", "solver steps", "hidden grader labels"] } },
    package_destination: destination,
    validation: config.validation,
    required_package_paths: [...REQUIRED_PATHS, ...controlFiles(config)],
    required_package_directories: REQUIRED_DIRECTORIES,
    review_protocol: join(contracts, "review-dialogue.md"),
    instruction: INSTRUCTION,
    research_process: research,
  };
  const contextPath = join(task, "inputs", "author", "agent-context.json");
  writeAtomic(contextPath, fileText(context));
  return {
    prepared: true,
    task_dir: task,
    context: contextPath,
    question_type: questionType,
    skill_root: join(task, "skillbank"),
    skill_digest: digest,
    stage_skill_root: skill.root,
    stage_skill_digest: skill.digest,
    common_specs: specs,
    package_destination: join(task, destination),
    validation: config.validation,
    required_package_paths: [...REQUIRED_PATHS, ...controlFiles(config)],
    required_package_directories: REQUIRED_DIRECTORIES,
    source_package: source,
    next: "conduct live inquiry while authoring in the task; review and finish against the actual package, then finalize",
  };
}

/** The required paths of a package, first failure reported. */
export function checkRequiredPaths(root: string): void {
  for (const path of REQUIRED_PATHS) {
    const full = join(root, path);
    if (!existsSync(full) || lstatSync(full).isSymbolicLink()) fail(`initial package is missing required path: ${path}`);
    if (REQUIRED_DIRECTORIES.includes(path)) {
      if (!statSync(full).isDirectory()) fail(`initial package path must be a directory: ${path}`);
    } else if (!statSync(full).isFile()) fail(`initial package required path is invalid: ${path}`);
  }
}

/** environment/resource.json: schema 1 and a resources array of complete records. */
export function checkResourceJson(root: string): void {
  const environment = join(root, "environment");
  const path = join(environment, "resource.json");
  if (lstatSync(environment).isSymbolicLink() || !existsSync(path) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isFile()) fail("environment/resource.json must be a regular public file; see contracts/external-resources.md");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
  } catch {
    fail("environment/resource.json must contain readable UTF-8 JSON");
  }
  if (!isObject(value) || typeof value.schema_version !== "number" || value.schema_version !== 1 || !Number.isInteger(value.schema_version) || isFloatLiteral(path)) fail("environment/resource.json requires schema_version=1");
  const resources = (value as Obj).resources;
  if (!Array.isArray(resources)) fail("environment/resource.json requires a resources array (empty when none are used)");
  (resources as unknown[]).forEach((item, index) => {
    if (!isObject(item)) fail(`environment/resource.json: resources[${index}] must be an object`);
    for (const field of RESOURCE_FIELDS) {
      const text = (item as Obj)[field];
      if (typeof text !== "string" || text.trim() === "") fail(`environment/resource.json: resources[${index}].${field} must be a nonempty string`);
    }
  });
}

/** Whether the file spells schema_version as a real (`1.0`), which JSON.parse would read as an integer. */
function isFloatLiteral(path: string): boolean {
  return /"schema_version"\s*:\s*-?\d+(\.\d+|[eE][-+]?\d+)/.test(readFileSync(path, "utf8"));
}

/** TOML read by the host's Python tomllib; reals are tagged so they stay reals. */
export function readToml(path: string): Obj {
  const script = [
    "import json,sys,tomllib",
    "def tag(v):",
    "  if isinstance(v,bool): return v",
    "  if isinstance(v,float): return {'__real__': repr(v)}",
    "  if isinstance(v,dict): return {k: tag(x) for k,x in v.items()}",
    "  if isinstance(v,list): return [tag(x) for x in v]",
    "  if hasattr(v,'isoformat'): return {'__datetime__': v.isoformat()}",
    "  return v",
    "try:",
    "  data=tomllib.loads(open(sys.argv[1],'rb').read().decode('utf-8'))",
    "except Exception as e:",
    "  print(json.dumps({'__error__': str(e)})); sys.exit(0)",
    "print(json.dumps({'__value__': tag(data)}))",
  ].join("\n");
  const result = JSON.parse(execFileSync("python3", ["-I", "-c", script, path], { encoding: "utf8" })) as Obj;
  if ("__error__" in result) fail(`task.toml is not valid TOML; repair the external package: ${String(result.__error__)}`);
  return result.__value__ as Obj;
}

const isPositiveInteger = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && value > 0;
const isTable = (value: unknown): value is Obj => isObject(value) && !("__real__" in value) && !("__datetime__" in value);

/** A versioned image: a sha256 digest, or a tag other than `latest`. */
export function versionedImage(image: unknown): boolean {
  if (typeof image !== "string" || image === "" || /\s/.test(image)) return false;
  const at = image.lastIndexOf("@");
  if (at >= 0) return at > 0 && /^sha256:[0-9a-fA-F]{64}$/.test(image.slice(at + 1));
  const last = image.slice(image.lastIndexOf("/") + 1);
  const colon = last.lastIndexOf(":");
  if (colon <= 0 || colon === last.length - 1) return false;
  return last.slice(colon + 1) !== "latest";
}

/** task.toml: the Harbor 1.3 run contract. */
export function checkTaskToml(root: string): Obj {
  const toml = readToml(join(root, "task.toml"));
  const reject = (what: string): never => fail(`task.toml ${what}; repair the external package`);
  if (toml.schema_version !== "1.3") reject('schema_version must be "1.3"');
  const task = toml.task;
  if (!isTable(task) || typeof task.name !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(task.name)) reject("requires [task].name in organization/name form");
  const environment = toml.environment;
  if (!isTable(environment)) reject("requires an [environment] table");
  const env = environment as Obj;
  if (typeof env.workdir !== "string" || !env.workdir.startsWith("/")) reject("environment.workdir must be absolute");
  if (!versionedImage(env.docker_image)) reject("environment.docker_image requires a version tag or sha256 digest");
  if (!isTable(toml.agent)) reject("requires an [agent] table");
  if (!isPositiveInteger((toml.agent as Obj).timeout_sec)) reject("agent.timeout_sec must be a positive integer");
  if (!isTable(toml.verifier)) reject("requires a [verifier] table");
  const verifier = toml.verifier as Obj;
  if (verifier.environment_mode !== "separate") reject('verifier.environment_mode must be "separate"');
  if (!isPositiveInteger(verifier.timeout_sec)) reject("verifier.timeout_sec must be a positive integer");
  const artifacts = toml.artifacts;
  if (!Array.isArray(artifacts) || artifacts.length === 0) reject("requires a non-empty top-level artifacts list");
  (artifacts as unknown[]).forEach((artifact, index) => {
    const ok = isTable(artifact)
      && typeof artifact.source === "string" && artifact.source.startsWith("/")
      && typeof artifact.destination === "string" && artifact.destination.trim() !== "" && !artifact.destination.startsWith("/")
      && artifact.destination !== "." && !artifact.destination.split("/").includes("..");
    if (!ok) reject(`artifacts[${index}] must declare an absolute source and relative destination`);
  });
  return toml;
}

/** Copy a package tree, without Python's caches, to its destination through a staging sibling and a rename. */
function publishCopy(source: string, destination: string): void {
  const rel = relative(source, destination);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) fail("initial package source and destination overlap");
  stagePackageDigest(source); // refuses symbolic links anywhere in the tree
  mkdirSync(dirname(destination), { recursive: true });
  const staging = join(dirname(destination), `.staging-${process.pid}-${Date.now()}`);
  try {
    cpSync(source, staging, { recursive: true, preserveTimestamps: true });
    dropCaches(staging);
    rmSync(destination, { recursive: true, force: true });
    renameSync(staging, destination);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function controlFiles(config: Obj) {
  return configuredPlan(config)?.repeats ? ["build/Dockerfile", "solution/baseline.sh", "solution/solve.sh"] : [];
}

export function checkRunContract(task: string, root: string, config: Obj): void {
  const toml = checkTaskToml(root);
  const cases = join(root,"solution","verifier-cases.json");
  if (existsSync(cases)) verifierCases(readJson(cases), toml.submission_format);
  if (toml.submission_format === "terminal-v1") {
    const env = toml.environment as Obj;
    const artifacts = toml.artifacts as Obj[];
    if (env.workdir !== "/app" || artifacts.length !== 1 || artifacts[0]?.source !== "/app/outputs" || artifacts[0]?.destination !== "outputs" ||
        !isPositiveInteger(env.cpus) || !isPositiveInteger(env.memory_mb)) fail("terminal-v1 requires /app, /app/outputs → outputs and explicit CPU/memory limits");
    if (existsSync(join(root, "environment", "outputs"))) fail("terminal-v1 must start with empty outputs");
    const limits = toml.calibration;
    if (!isTable(limits) || !isPositiveInteger(limits.baseline_timeout_sec) || !isPositiveInteger(limits.reference_timeout_sec)) {
      fail("terminal-v1 requires positive calibration.baseline_timeout_sec and calibration.reference_timeout_sec");
    }
    const probe = readJson<unknown>(join(root, "environment", "probe.json"));
    if (!isObject(probe) || probe.python !== TERMINAL.python || !Array.isArray(probe.commands) || !probe.commands.includes("bash") ||
        probe.commands.length > 32 || probe.commands.some((cmd: unknown) => typeof cmd !== "string" || !/^[A-Za-z0-9][A-Za-z0-9+_.-]{0,63}$/.test(cmd)) ||
        !Array.isArray(probe.packages) || probe.packages.some((dep: unknown) => !isObject(dep) ||
          ["name", "module", "version"].some((key) => typeof dep[key] !== "string" || !dep[key].trim()))) {
      fail("terminal-v1 requires environment/probe.json with Python " + TERMINAL.python + ", commands including bash and pinned packages");
    }
  }
  for (const file of controlFiles(config)) {
    const path = join(root, file);
    if (!existsSync(path) || !lstatSync(path).isFile() || statSync(path).size === 0) fail(`validation requires ${file}`);
  }
  const plan = configuredPlan(config);
  if (!plan) return;
  const env = toml.environment as Obj;
  if (plan.repeats) {
    const digest = fileSha256(join(root, "build", "Dockerfile"));
    const receipt = join(task, "work", "images", "builds", `${digest}.json`);
    if (!/@sha256:[0-9a-f]{64}$/.test(String(env.docker_image)) || !existsSync(receipt) || !readFileSync(receipt, "utf8").includes(JSON.stringify(env.docker_image))) {
      fail("build build/Dockerfile with taskforge_image and pin the returned image in environment.docker_image");
    }
  }
  for (const key of ["cpus", "memory_mb"]) if (key in env && !isPositiveInteger(env[key])) fail(`environment.${key} must be a positive integer`);
  if (isObject(config.researcher) && config.researcher.timeout_sec !== undefined && config.researcher.timeout_sec !== (toml.agent as Obj).timeout_sec) fail("researcher timeout contradicts the package agent timeout");
}

/** Stage03 finalize. */
export function authorFinalize(taskDir: string, packageDir: string): Obj {
  const { task, manifest, config, questionType, questionId, brief } = checkedTask(taskDir);
  const skill = stageSkill();
  const source = resolve(packageDir);
  if (!existsSync(source) || lstatSync(packageDir).isSymbolicLink() || !statSync(source).isDirectory()) fail(`initial package source must be an existing regular directory: ${source}`);
  const receipt = requireInquiry(task, "author", briefInputs(task), [source]);
  checkRequiredPaths(source);
  checkResourceJson(source);
  checkRunContract(task, source, config);
  const destination = join(task, "artifacts", questionId, "v1", "problems");
  publishCopy(source, destination);
  checkRequiredPaths(destination);
  writeAtomic(join(task, "artifacts", questionId, "v1", "trace", "research-process.json"), fileText(verifiedJournal(task)));
  const digest = stagePackageDigest(destination);
  const next: Obj = { ...manifest };
  delete next.manifest_sha256;
  next.initial_package = {
    root: `artifacts/${questionId}/v1/problems`,
    sha256: digest,
    brief_json_sha256: fileSha256(brief.json),
    brief_markdown_sha256: fileSha256(brief.markdown),
    skill: { root: "skillbank", digest: skillDigest(task), loaded_for_stage: "author" },
    stage_skill: skill,
    difficulty_layout: "none-at-initial-authoring",
    research_process: receipt,
  };
  next.updated_at = nowIso();
  if (isObject(next.validation) && typeof next.validation.analysis_threshold === "number") next.validation = { ...next.validation, analysis_threshold: new Real(next.validation.analysis_threshold) };
  next.manifest_sha256 = canonicalSha256(next);
  const manifestPath = join(task, "inputs", "input-manifest.json");
  writeAtomic(manifestPath, fileText(next));
  return { ready: true, task_dir: task, package: destination, package_sha256: digest, manifest: manifestPath, question_type: questionType };
}

function nowIso(): string {
  return new Date().toISOString().replace("Z", "000+00:00");
}
