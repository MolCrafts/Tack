/**
 * The solve part (spec §8): blind rounds of a frozen Harbor package, each one
 * molq job that runs an official agent CLI (or, for calibration, the package's
 * reference solution) in the task's own image. The job holds the statement,
 * `environment/`, the CLI binary and the model credential — never `tests/`,
 * `solution/` (for a blind round), other tasks or anything of Tack's (Q5, Q6).
 * When the solver job ends, the grade part submits the verifier job.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { accountProvider, type Account, type HeadlessLaunch, type HeadlessSpec } from "@tack/harness";
import { resolveAccount } from "../shared/accounts.js";
import { envFile, type TaskforgeConfig } from "../shared/config.js";
import { allJobs, submit, type JobRecord, type RoundRef } from "../shared/jobs.js";
import { refuseStopped } from "../shared/stop.js";
import { parseToml, readJson, writeJson, type Frozen } from "../shared/task.js";
import { blindTask, type BlindTask } from "../flow/blind.js";
import { TERMINAL } from "../flow/validation.js";

export type Control = "null" | "baseline" | "reference" | "case";
export interface Solver { harness: string; model: string; effort?: string }
export type Headless = (harness: string, spec: HeadlessSpec) => HeadlessLaunch;

const TASK_MOUNT = "/q-task";
const AGENT_MOUNT = "/q-agent";
const SUBMISSION_MOUNT = "/q-submission";
const AGENT_LOGS = "/logs/agent";
const VERIFIER_LOGS = "/logs/verifier";
/** Job wall clock beyond the agent's limit: setup and collecting. molq counts neither the machine's start nor the copying. */
const SOLVER_OVERHEAD_SEC = 900;
const VERIFIER_OVERHEAD_SEC = 900;

export interface Artifact {
  source: string;
  destination: string;
}

export interface PackageFacts {
  image: string;
  workdir: string;
  cpus: number;
  memoryMb: number;
  agentTimeout: number;
  verifierTimeout: number;
  artifacts: Artifact[];
  name: string;
}

export function packageFacts(frozen: Frozen): PackageFacts {
  const toml = frozen.task_toml as Record<string, Record<string, unknown> | unknown>;
  const environment = (toml.environment ?? {}) as Record<string, unknown>;
  const agent = (toml.agent ?? {}) as Record<string, unknown>;
  const verifier = (toml.verifier ?? {}) as Record<string, unknown>;
  const artifacts = Array.isArray(toml.artifacts) ? (toml.artifacts as Artifact[]) : [{ source: "/app/outputs", destination: "outputs" }];
  return {
    image: String(environment.docker_image),
    workdir: typeof environment.workdir === "string" ? environment.workdir : "/app",
    cpus: Number(environment.cpus ?? 4),
    memoryMb: Number(environment.memory_mb ?? 8192),
    agentTimeout: Number(agent.timeout_sec),
    verifierTimeout: Number(verifier.timeout_sec),
    artifacts,
    name: String(((toml.task ?? {}) as Record<string, unknown>).name ?? "task"),
  };
}

const q = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function resources(cpus: number, memoryMb: number, seconds: number): Record<string, unknown> {
  return { nodes: 1, tasks: 1, cpus_per_task: Math.max(1, Math.ceil(cpus)), memory_bytes: String(Math.max(1024, Math.ceil(memoryMb)) * 1024 * 1024), time_limit_seconds: Math.min(86400, Math.ceil(seconds)) };
}

/** Copy the public environment into the workdir and prepare artifact directories. */
function setupLines(facts: PackageFacts): string[] {
  return [
    `W=${q(facts.workdir)}`,
    `mkdir -p "$W" ${AGENT_LOGS} ${VERIFIER_LOGS}`,
    // A non-root job cannot set timestamps or ownership on a mounted workdir.
    `cp -R ${TASK_MOUNT}/environment/. "$W"/`,
    ...facts.artifacts.map((artifact) => `mkdir -p ${q(artifact.source)}`),
    `cd "$W"`,
  ];
}

function collectLines(facts: PackageFacts): string[] {
  return [
    `mkdir -p "$RUN/artifacts" "$RUN/logs"`,
    `cp -a ${AGENT_LOGS} "$RUN/logs/" 2>/dev/null || true`,
    // Codex arg0 shims are temporary links to the mounted CLI outside RUN.
    // Preserve sessions/events, but do not archive these process-local shims.
    `rm -rf "$RUN/logs/agent/tmp"`,
    ...facts.artifacts.map((artifact) => `mkdir -p "$RUN/artifacts"/${q(artifact.destination)} && cp -a ${q(artifact.source)}/. "$RUN/artifacts"/${q(artifact.destination)}/ 2>/dev/null || true`),
    // A submission is regular files; a link is not graded content.
    `find "$RUN/logs" "$RUN/artifacts" -type l -print -delete > "$RUN/removed-links.txt" 2>/dev/null || true`,
  ];
}

export interface SolverPlan {
  spec: Record<string, unknown>;
  summary: Record<string, unknown>;
  /** The model account the solver runs on (its id), when accounts are configured. */
  account?: string;
}

/** The job variable an account's key is passed in (jobs never name Tack). */
const ACCOUNT_KEY_ENV = "MODEL_API_KEY";

/** Guest command only. The scheduler still owns the job, limits and staging.
 * Measure the same harness/control command that a legacy task would run.
 * timing.txt holds that command's own seconds and exit code: the environment
 * check before it and the output check after it are not solver time. A refused
 * output is graded as empty, and usage.json says why and what was there. */
export const measuredRun = String.raw`
import importlib.metadata, json, os, platform, re, resource, shutil, signal, subprocess, sys, time
from pathlib import Path
signal.alarm(30)
start = time.monotonic()
root = Path(os.environ["RUN"])
probe = json.loads(Path("/q-task/environment/probe.json").read_text())
commands = {cmd: shutil.which(cmd) for cmd in probe["commands"]}
if platform.system() != "Linux" or not platform.python_version().startswith(probe["python"]+".") or not all(commands.values()):
    raise RuntimeError("Guest runtime or required tool unavailable")
versions = {}
for dep in probe["packages"]:
    versions[dep["name"]] = importlib.metadata.version(dep["name"])
    if versions[dep["name"]] != dep["version"]:
        raise RuntimeError("Wrong version for " + dep["name"])
    importlib.import_module(dep["module"])
info = dict(system=platform.system(), arch=platform.machine(), python=platform.python_version(),
            commands=commands, packages=versions, start_sec=time.monotonic()-start)
signal.alarm(0)
began = time.monotonic()
rc = subprocess.run(["bash", "-c", sys.argv[1]]).returncode
ran = time.monotonic() - began
rc = rc if rc >= 0 else 128-rc
usage = resource.getrusage(resource.RUSAGE_CHILDREN)
out = Path("/app/outputs")
rejected = None
try:
    if out.is_symlink() or not out.is_dir():
        raise ValueError("the output directory is missing or is not a directory")
    files = {}
    size = 0
    for p in out.iterdir():
        if len(files) >= ${TERMINAL.files}:
            raise ValueError("more than ${TERMINAL.files} output files")
        if p.is_symlink() or not p.is_file():
            raise ValueError("not a regular file: " + p.name)
        if not re.fullmatch("${TERMINAL.name}", p.name):
            raise ValueError("file name not allowed: " + p.name)
        size += p.stat().st_size
        if size > ${TERMINAL.bytes}:
            raise ValueError("output too large")
        try:
            files[p.name] = p.read_bytes().decode()
        except UnicodeDecodeError:
            raise ValueError("not UTF-8 text: " + p.name)
    if len({name.lower() for name in files}) != len(files):
        raise ValueError("case-insensitive filename collision")
    if len(json.dumps({"files":files},ensure_ascii=False,separators=(",",":")).encode()) > ${TERMINAL.bytes}:
        raise ValueError("submission too large")
except (ValueError, OSError) as error:
    names = []
    if out.is_dir() and not out.is_symlink():
        for base, _, found in os.walk(out):
            names += [os.path.relpath(os.path.join(base, name), out)[:200] for name in found[:50-len(names)]]
            if len(names) >= 50:
                break
    rejected = dict(reason=str(error)[:300], files=names)
    # Do not let cp follow a substituted output root or stage special files.
    if out.is_symlink() or out.exists():
        out.rename("/app/rejected-" + os.urandom(8).hex())
    out.mkdir()
(root/"usage.json").write_text(json.dumps(dict(environment=info, cpu_sec=usage.ru_utime+usage.ru_stime, peak_kib=usage.ru_maxrss, rejected=rejected)))
(root/"timing.txt").write_text(str(int(ran)) + " " + str(rc) + "\n")
sys.exit(rc)
`;

/** The solver job of one round. */
export function solverSpec(config: TaskforgeConfig, task: string, frozen: Frozen, mode: "blind" | "oracle", headless: Headless, solver: Solver, control?: Control, timeout?: number): SolverPlan {
  const facts = packageFacts(frozen);
  if (timeout !== undefined) facts.agentTimeout = Math.min(facts.agentTimeout, timeout);
  const root = frozen.root;
  const mounts: { source: string; target: string }[] = [
    { source: join(root, "environment"), target: `${TASK_MOUNT}/environment` },
    { source: join(root, "instruction.md"), target: `${TASK_MOUNT}/instruction.md` },
  ];
  const env: Record<string, string> = { ...config.jobEnv };
  let run: string;
  let launch: HeadlessLaunch | undefined;
  let account: Account | undefined;
  if (mode === "oracle" && control === "null") {
    run = "true";
  } else if (mode === "oracle") {
    const script = control === "baseline" ? "baseline.sh" : "solve.sh";
    if (!existsSync(join(root, "solution", script))) throw new Error(`v${frozen.version} has no solution/${script} to calibrate with`);
    mounts.push({ source: join(root, "solution"), target: `${TASK_MOUNT}/solution` });
    run = `timeout -k 30 ${facts.agentTimeout} bash ${TASK_MOUNT}/solution/${script} > "$RUN/solve.stdout" 2> "$RUN/solve.stderr"`;
  } else {
    const cliName = solver.harness === "claude-code" ? "claude" : solver.harness;
    const binary = config.solver.cliBinaries[cliName];
    if (binary === undefined || !existsSync(binary)) throw new Error(`no ${cliName} binary configured for solver jobs (solver.cliBinaries.${cliName})`);
    mounts.push({ source: binary, target: `${AGENT_MOUNT}/bin/${cliName}` });
    const codeModeHost = config.solver.cliBinaries["codex-code-mode-host"];
    if (cliName === "codex" && codeModeHost !== undefined) {
      if (!existsSync(codeModeHost)) throw new Error("configured codex-code-mode-host binary does not exist");
      mounts.push({ source: codeModeHost, target: `${AGENT_MOUNT}/bin/codex-code-mode-host` });
    }
    if (config.solver.caFile !== undefined) {
      mounts.push({ source: config.solver.caFile, target: `${AGENT_MOUNT}/ca.crt` });
      env.SSL_CERT_FILE = `${AGENT_MOUNT}/ca.crt`;
    }
    // The configured account (read now, so a switch in the config applies to the next round), else the fixed provider.
    account = resolveAccount(config.solver.account, solver.harness);
    const provider = account !== undefined ? accountProvider(account, ACCOUNT_KEY_ENV) : config.solver.provider;
    if (provider.baseUrl === "" || provider.apiKeyEnv === "") throw new Error("configure solver.accounts, or solver.provider.baseUrl and solver.provider.apiKeyEnv");
    launch = headless(solver.harness, {
      model: solver.model,
      ...(solver.effort !== undefined && { effort: solver.effort }),
      instructionPath: `${TASK_MOUNT}/instruction.md`,
      workdir: facts.workdir,
      logsDir: AGENT_LOGS,
      provider,
      cliPath: `${AGENT_MOUNT}/bin/${cliName}`,
    });
    const secrets: Record<string, string> = account !== undefined ? { [ACCOUNT_KEY_ENV]: account.token } : {};
    if (account === undefined) for (const file of config.solver.secretEnvFiles) Object.assign(secrets, envFile(file));
    for (const name of launch.secretEnv) {
      if (secrets[name] === undefined) throw new Error(`the solver credential ${name} is not in solver.secretEnvFiles`);
      env[name] = secrets[name]!;
    }
    Object.assign(env, config.solver.env);
    run = `timeout -k 30 ${facts.agentTimeout} bash -c ${q(launch.shell)}`;
  }
  const measured = frozen.task_toml.submission_format === "terminal-v1";
  if (measured) {
    run = 'export RUN; python3 -I -c ' + q(measuredRun) + " " + q(run);
  }
  const script = [
    "set -eu",
    'RUN="$PWD"',
    // A machine that mounts the host's storage would show the solver the answers.
    ...(mode === "blind" ? [`if [ -e ${q(join(root, "instruction.md"))} ]; then echo "this machine mounts the questions' storage: no blind round can run on it" >&2; exit 1; fi`] : []),
    ...setupLines(facts),
    "set +e",
    "start=$(date +%s)",
    `${run}`,
    "rc=$?",
    "elapsed=$(($(date +%s)-start))",
    ...(measured ? ['if [ -f "$RUN/timing.txt" ]; then read -r elapsed rc < "$RUN/timing.txt"; fi'] : []),
    ...collectLines(facts),
    'if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then termination=time_limit; else termination=finished; fi',
    `printf '{"exit_code":%d,"elapsed_sec":%d,"termination":"%s","mode":"${mode}"}\\n' "$rc" "$elapsed" "$termination" > "$RUN/solver.json"`,
    "exit 0",
  ].join("\n");
  return {
    spec: {
      execution: { container: { image: facts.image, mounts }, env, units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", script] } }] },
      resources: resources(facts.cpus, facts.memoryMb, facts.agentTimeout + SOLVER_OVERHEAD_SEC),
      scheduling: { name: `q-${mode}-${facts.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`.slice(0, 100) },
    },
    summary: {
      mode, control, image: facts.image, package_digest: frozen.digest, agent_timeout_sec: facts.agentTimeout,
      ...(launch !== undefined && { harness: solver.harness, model: solver.model, effort: solver.effort ?? null, argv: launch.argv, env_names: Object.keys(env).sort() }),
      ...(account !== undefined && { account: account.id }),
      mounts: mounts.map((mount) => ({ source: mount.source, target: mount.target })),
    },
    ...(account !== undefined && { account: account.id }),
  };
}

/** The verifier job of one round: a fresh environment with the round's artifacts and `tests/`. */
export function verifierSpec(config: TaskforgeConfig, task: string, frozen: Frozen, roundDir: string): SolverPlan {
  const facts = packageFacts(frozen);
  const root = frozen.root;
  const mounts = [
    { source: join(root, "environment"), target: `${TASK_MOUNT}/environment` },
    { source: join(root, "tests"), target: "/tests" },
    { source: join(roundDir, "artifacts"), target: SUBMISSION_MOUNT },
  ];
  const script = [
    "set -eu",
    'RUN="$PWD"',
    ...setupLines(facts),
    "set +e",
    ...facts.artifacts.map((artifact) => `cp -a ${SUBMISSION_MOUNT}/${q(artifact.destination)}/. ${q(artifact.source)}/ 2>/dev/null || true`),
    `timeout -k 30 ${facts.verifierTimeout} bash /tests/test.sh > "$RUN/test.stdout" 2> "$RUN/test.stderr"`,
    "rc=$?",
    `mkdir -p "$RUN/verifier" && cp -a ${VERIFIER_LOGS}/. "$RUN/verifier/" 2>/dev/null || true`,
    `printf '{"exit_code":%d}\\n' "$rc" > "$RUN/verifier.json"`,
    "exit 0",
  ].join("\n");
  return {
    spec: {
      execution: { container: { image: facts.image, mounts }, env: { ...config.jobEnv }, units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", script] } }] },
      resources: resources(facts.cpus, facts.memoryMb, facts.verifierTimeout + VERIFIER_OVERHEAD_SEC),
      scheduling: { name: `q-verify-${facts.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`.slice(0, 100) },
    },
    summary: { image: facts.image, package_digest: frozen.digest, verifier_timeout_sec: facts.verifierTimeout, mounts: mounts.map((mount) => ({ source: mount.source, target: mount.target })) },
  };
}

/**
 * The package a round runs and the limits it is judged by: the package
 * Stage03 or Stage07 published (artifacts/<question_id>/vN/problems),
 * unchanged since, with the research-loop-v2 protocol of the task's
 * configuration.
 */
export interface RoundPackage {
  protocol: BlindTask["protocol"];
  config: BlindTask["config"];
  configSha256: string;
  frozen: Frozen;
  rounds: number;
  timeout: number;
  threshold: number;
  /** The revision directory (artifacts/<question_id>/vN), relative to the task. */
  revision: string;
}

export function roundPackage(task: string, version?: number): RoundPackage {
  const t = blindTask(task);
  const current = Number(/v(\d+)$/.exec(t.revision)?.[1]);
  if (version !== undefined && version !== current) throw new Error(`v${version} is not the current package; the current one is ${t.revision}`);
  return {
    protocol: t.protocol, config: t.config, configSha256: t.configSha256,
    frozen: { version: current, digest: t.packageSha256, task_toml: parseToml(join(t.packageRoot, "task.toml")), root: t.packageRoot },
    rounds: t.protocol.max_blind_rounds,
    timeout: t.timeout,
    threshold: t.protocol.analysis_threshold,
    revision: t.revision,
  };
}

/** A flow task's revision directory artifacts/<question_id>/vN (found without re-hashing the package). */
export function flowRevision(task: string, version: number): string {
  const artifacts = join(task, "artifacts");
  const found = existsSync(artifacts) ? readdirSync(artifacts).map((id) => join(artifacts, id, `v${version}`)).filter((dir) => existsSync(dir)) : [];
  if (found.length !== 1) throw new Error(`expected one artifacts/<question_id>/v${version} in ${task}, found ${found.length}`);
  return found[0]!;
}

/** Where the execution service keeps a flow revision's own records (receipt, rounds). */
export function serviceDir(task: string, version: number): string {
  return join(flowRevision(task, version), "trace", "validation", "service");
}

export function roundsRoot(task: string, version: number, mode: "blind" | "oracle"): string {
  return join(serviceDir(task, version), mode);
}

/** Round directories of a version and mode, in order. */
export function roundDirs(task: string, version: number, mode: "blind" | "oracle"): string[] {
  const root = roundsRoot(task, version, mode);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^round-\d+$/.test(name)).sort((a, b) => Number(a.slice(6)) - Number(b.slice(6))).map((name) => join(root, name));
}

export interface RoundResult {
  /** The round's own id, kept through regrades; jobs name it. Absent on rounds older than it. */
  id?: string;
  round: number;
  mode: "blind" | "oracle";
  version: number;
  batch: string;
  status: "claim" | "pending_verifier" | "running" | "grading" | "scored" | "platform_failure" | "grading_failed";
  reward?: number;
  score?: number;
  submitted?: boolean;
  task_name?: string;
  trial_name?: string;
  started_at?: string;
  finished_at?: string;
  termination?: string;
  elapsed_sec?: number;
  environment?: Record<string, unknown>;
  cpu_sec?: number;
  peak_kib?: number;
  budget_exceeded?: boolean;
  /** terminal-v1: why the output was refused (and graded as empty), and the first files it held. */
  submission_error?: string;
  rejected_files?: string[];
  exit_code?: number | null;
  reason?: string;
  solver_run?: string;
  verifier_run?: string;
  package_digest?: string;
  task_config_sha256?: string;
  submission_sha256?: string;
  previous_result_sha256?: string;
  /** Planned: pending_verifier because the last verifier did not run, not because it waits its turn. */
  verifier_unrun?: boolean;
  /** Planned: verifiers started again on the same submission and tests. Each counts as a trial. */
  verifier_retries?: number;
  control?: Control;
  verifier_case?: { name: string; min_score: number; max_score: number };
  attempt?: number;
  core_seconds_reserved?: number;
  timeout_sec?: number;
  harness?: string;
  model?: string;
  effort?: string;
  /** The model account the solver ran on. */
  account?: string;
}

/** A round as reports and deliveries show it: without private diagnostics or the model account. */
export function reportedRound({ reason: _diagnostic, account: _account, ...round }: RoundResult): RoundResult {
  return round;
}

export function roundResult(dir: string): RoundResult | undefined {
  return readJson<RoundResult>(join(dir, "round.json"));
}

/**
 * The round a job belongs to, or undefined once another round took its place
 * (the path is used again after a change of scale or tests). Records without
 * an id are matched by their package and by the run the round names.
 */
export function boundRound(job: JobRecord): RoundResult | undefined {
  const ref = job.round!;
  const round = roundResult(ref.dir);
  if (round === undefined || ref.id !== round.id) return undefined;
  if (ref.id !== undefined) return round;
  const run = job.kind === "verifier" ? round.verifier_run : round.solver_run;
  return round.package_digest === job.summary.package_digest && (run === undefined || run === job.runId) ? round : undefined;
}

/** Start `count` rounds (in parallel) of a frozen version. Platform failures do not use up round numbers. */
export async function startRounds(
  config: TaskforgeConfig,
  request: { task: string; version: number; mode: "blind" | "oracle"; count?: number; harness?: string; model?: string; effort?: string; sessionId?: string },
  headless: Headless,
): Promise<Record<string, unknown>> {
  const pkg = roundPackage(request.task, request.version);
  if (pkg.protocol.plan) throw new Error("use the task's validation plan");
  refuseStopped(request.task);
  const frozen = pkg.frozen;
  closeInterrupted(config, request.task, request.version);
  const existing = roundDirs(request.task, request.version, request.mode).map((dir) => ({ dir, result: roundResult(dir) }));
  if (existing.some((item) => item.result?.status === "claim")) throw new Error("impossibility claim requires separate adjudication");
  const valid = existing.filter((item) => item.result !== undefined && item.result.status !== "platform_failure");
  if (existing.some((item) => item.result === undefined || item.result.status === "running" || item.result.status === "grading")) {
    throw new Error(`v${request.version} already has ${request.mode} rounds in progress; wait for their notice`);
  }
  const defaultCount = request.mode === "oracle" ? 1 : Math.max(0, pkg.rounds - valid.length);
  const count = request.count ?? defaultCount;
  if (!Number.isInteger(count) || count < 1 || count > 8) throw new Error(`count must be 1–8 (${valid.length} valid ${request.mode} rounds of v${request.version} so far; the task asks for ${pkg.rounds})`);
  const solver = { harness: request.harness ?? config.solver.harness, model: request.model ?? config.solver.model, ...((request.effort ?? config.solver.effort) !== undefined && { effort: request.effort ?? config.solver.effort }) };
  if (request.mode === "blind" && solver.model === "") throw new Error("no solver model configured");
  const facts = packageFacts(frozen);
  if (request.mode === "blind" && facts.agentTimeout !== pkg.timeout) {
    throw new Error(`[agent].timeout_sec (${facts.agentTimeout}) differs from the task's blind time limit (${pkg.timeout}); fix the package in this version first`);
  }
  const batch = `b${Date.now().toString(36)}`;
  const started: Record<string, unknown>[] = [];
  let next = existing.length + 1;
  for (let index = 0; index < count; index++, next++) {
    started.push(await submitRound(config, request, frozen, headless, solver, batch, next));
  }
  return {
    started: true, version: request.version, mode: request.mode, batch, rounds: started, solver,
    next: "The rounds run on the cluster; each is graded in a separate verifier job. End your turn: this session gets one message when every round of this batch is graded. Do not poll.",
  };
}

export function writeRound(dir: string, result: RoundResult): void {
  writeJson(join(dir, "round.json"), result);
}

/** The rounds this process is submitting now. */
const submitting = new Set<string>();

/**
 * Close the rounds whose submission was cut off (the host stopped before their
 * job was recorded): no job will settle them, and they would block every later
 * run. A round whose job was recorded is left to the watcher.
 */
export function closeInterrupted(config: TaskforgeConfig, task: string, version: number): void {
  const cut = (["oracle", "blind"] as const).flatMap((mode) => roundDirs(task, version, mode)).flatMap((dir) => {
    const result = roundResult(dir);
    return result?.status === "running" && result.solver_run === undefined && !submitting.has(dir) ? [{ dir, result }] : [];
  });
  if (cut.length === 0) return;
  const known = new Set(allJobs(config).filter((job) => job.kind === "solver" && boundRound(job) !== undefined).map((job) => job.round!.dir));
  for (const { dir, result } of cut) {
    if (!known.has(dir)) writeRound(dir, { ...result, status: "platform_failure", reason: "the host stopped while submitting this round" });
  }
}

/** Record the round, bound to its slot, before awaiting compute. A refused submission leaves no empty round. */
export async function submitRound(
  config: TaskforgeConfig, request: { task: string; version: number; mode: RoundRef["mode"]; sessionId?: string },
  frozen: Frozen, headless: Headless, solver: Solver, batch: string, index: number,
  slot?: { attempt: number; task_config_sha256: string; core_seconds_reserved: number; timeout_sec: number; control?: Control },
) {
  const { task, version, mode, sessionId } = request;
  const dir = join(roundsRoot(task, version, mode), `round-${String(index).padStart(2, "0")}`);
  const plan = solverSpec(config, task, frozen, mode, headless, solver, slot?.control, slot?.timeout_sec);
  const id = randomUUID();
  const round: RoundRef = { id, version, mode, batch, index, dir };
  mkdirSync(dirname(dir), { recursive: true });
  mkdirSync(dir);
  const record: RoundResult = {
    id, round: index, mode, version, batch, ...slot, status: "running", package_digest: frozen.digest,
    ...(mode === "blind" && { harness: solver.harness, model: solver.model, effort: solver.effort }), account: plan.account,
  };
  submitting.add(dir);
  writeRound(dir, record);
  let job;
  try {
    job = await submit(config, { kind: "solver", task, projectRoot: dir, name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, sessionId }, plan.spec);
  } catch (error) {
    if (readdirSync(dir).every((name) => name === "round.json")) {
      rmSync(join(dir, "round.json"), { force: true });
      rmdirSync(dir);
    } else writeRound(dir, { ...record, status: "platform_failure", reason: "submission refused" });
    throw error;
  } finally {
    submitting.delete(dir);
  }
  writeRound(dir, { ...record, solver_run: job.runId });
  return { round: index, dir: relative(task, dir), solver_run: job.runId, ...slot, ...(mode === "blind" && { model: solver.model }) };
}
