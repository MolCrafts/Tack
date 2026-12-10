/**
 * The solve part (spec §8): blind rounds of a frozen Harbor package, each one
 * molq job that runs an official agent CLI (or, for calibration, the package's
 * reference solution) in the task's own image. The job holds the statement,
 * `environment/`, the CLI binary and the model credential — never `tests/`,
 * `solution/` (for a blind round), other tasks or anything of Tack's (Q5, Q6).
 * When the solver job ends, the grade part submits the verifier job.
 */
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { accountProvider, type Account, type HeadlessLaunch, type HeadlessSpec } from "@tack/harness";
import { resolveAccount } from "../shared/accounts.js";
import { envFile, type QuestionConfig } from "../shared/config.js";
import { submit, type RoundRef } from "../shared/jobs.js";
import { isFlowTask, packageDir, parseToml, readJson, taskFile, verifyFrozen, writeJson, type Frozen } from "../shared/task.js";
import { blindTask } from "../flow/blind.js";

export type Headless = (harness: string, spec: HeadlessSpec) => HeadlessLaunch;

const TASK_MOUNT = "/q-task";
const AGENT_MOUNT = "/q-agent";
const SUBMISSION_MOUNT = "/q-submission";
const AGENT_LOGS = "/logs/agent";
const VERIFIER_LOGS = "/logs/verifier";
/** Job wall clock beyond the agent's limit: image pull, setup, staging back. */
const SOLVER_OVERHEAD_SEC = 2400;
const VERIFIER_OVERHEAD_SEC = 1800;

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
    `cp -a ${TASK_MOUNT}/environment/. "$W"/`,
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
    ...facts.artifacts.map((artifact) => `mkdir -p "$RUN/artifacts/${artifact.destination}" && cp -a ${q(artifact.source)}/. "$RUN/artifacts/${artifact.destination}/" 2>/dev/null || true`),
    // The stage-out refuses links pointing outside the run directory, which
    // would turn a real result into a platform failure: keep no links at all
    // (a submission is regular files; a link is not graded content).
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

/** The solver job of one round. */
export function solverSpec(config: QuestionConfig, task: string, frozen: Frozen, mode: "blind" | "oracle", headless: Headless, solver: { harness: string; model: string; effort?: string }): SolverPlan {
  const facts = packageFacts(frozen);
  const root = frozen.root ?? packageDir(task, frozen.version);
  const mounts: { source: string; target: string; read_only: boolean }[] = [
    { source: join(root, "environment"), target: `${TASK_MOUNT}/environment`, read_only: true },
    { source: join(root, "instruction.md"), target: `${TASK_MOUNT}/instruction.md`, read_only: true },
  ];
  const env: Record<string, string> = { ...config.jobEnv };
  let run: string;
  let launch: HeadlessLaunch | undefined;
  let account: Account | undefined;
  if (mode === "oracle") {
    if (!existsSync(join(root, "solution", "solve.sh"))) throw new Error(`v${frozen.version} has no solution/solve.sh to calibrate with`);
    mounts.push({ source: join(root, "solution"), target: `${TASK_MOUNT}/solution`, read_only: true });
    run = `timeout -k 30 ${facts.agentTimeout} bash ${TASK_MOUNT}/solution/solve.sh > "$RUN/solve.stdout" 2> "$RUN/solve.stderr"`;
  } else {
    const cliName = solver.harness === "claude-code" ? "claude" : solver.harness;
    const binary = config.solver.cliBinaries[cliName];
    if (binary === undefined || !existsSync(binary)) throw new Error(`no ${cliName} binary configured for solver jobs (solver.cliBinaries.${cliName})`);
    mounts.push({ source: binary, target: `${AGENT_MOUNT}/bin/${cliName}`, read_only: true });
    const codeModeHost = config.solver.cliBinaries["codex-code-mode-host"];
    if (cliName === "codex" && codeModeHost !== undefined) {
      if (!existsSync(codeModeHost)) throw new Error("configured codex-code-mode-host binary does not exist");
      mounts.push({ source: codeModeHost, target: `${AGENT_MOUNT}/bin/codex-code-mode-host`, read_only: true });
    }
    if (config.solver.caFile !== undefined) {
      mounts.push({ source: config.solver.caFile, target: `${AGENT_MOUNT}/ca.crt`, read_only: true });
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
  const script = [
    "set -u",
    'RUN="$PWD"',
    ...setupLines(facts),
    "start=$(date +%s)",
    `${run}`,
    "rc=$?",
    "end=$(date +%s)",
    ...collectLines(facts),
    'if [ "$rc" = 124 ] || [ "$rc" = 137 ]; then termination=time_limit; else termination=finished; fi',
    `printf '{"exit_code":%d,"elapsed_sec":%d,"termination":"%s","mode":"${mode}"}\\n' "$rc" "$((end-start))" "$termination" > "$RUN/solver.json"`,
    "exit 0",
  ].join("\n");
  return {
    spec: {
      execution: { container: { image: facts.image, mounts, env }, units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", script] } }] },
      resources: resources(facts.cpus, facts.memoryMb, facts.agentTimeout + SOLVER_OVERHEAD_SEC),
      scheduling: { name: `q-${mode}-${facts.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`.slice(0, 100) },
    },
    summary: {
      mode, image: facts.image, package_digest: frozen.digest, agent_timeout_sec: facts.agentTimeout,
      ...(launch !== undefined && { harness: solver.harness, model: solver.model, effort: solver.effort ?? null, argv: launch.argv, env_names: Object.keys(env).sort() }),
      ...(account !== undefined && { account: account.id }),
      mounts: mounts.map((mount) => ({ source: mount.source, target: mount.target })),
    },
    ...(account !== undefined && { account: account.id }),
  };
}

/** The verifier job of one round: a fresh environment with the round's artifacts and `tests/`. */
export function verifierSpec(config: QuestionConfig, task: string, frozen: Frozen, roundDir: string): SolverPlan {
  const facts = packageFacts(frozen);
  const root = frozen.root ?? packageDir(task, frozen.version);
  const mounts = [
    { source: join(root, "environment"), target: `${TASK_MOUNT}/environment`, read_only: true },
    { source: join(root, "tests"), target: "/tests", read_only: true },
    { source: join(roundDir, "artifacts"), target: SUBMISSION_MOUNT, read_only: true },
  ];
  const script = [
    "set -u",
    'RUN="$PWD"',
    ...setupLines(facts),
    ...facts.artifacts.map((artifact) => `cp -a ${SUBMISSION_MOUNT}/${artifact.destination}/. ${q(artifact.source)}/ 2>/dev/null || true`),
    `timeout -k 30 ${facts.verifierTimeout} bash /tests/test.sh > "$RUN/test.stdout" 2> "$RUN/test.stderr"`,
    "rc=$?",
    `mkdir -p "$RUN/verifier" && cp -a ${VERIFIER_LOGS}/. "$RUN/verifier/" 2>/dev/null || true`,
    `printf '{"exit_code":%d}\\n' "$rc" > "$RUN/verifier.json"`,
    "exit 0",
  ].join("\n");
  return {
    spec: {
      execution: { container: { image: facts.image, mounts, env: { ...config.jobEnv } }, units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", script] } }] },
      resources: resources(facts.cpus, facts.memoryMb, facts.verifierTimeout + VERIFIER_OVERHEAD_SEC),
      scheduling: { name: `q-verify-${facts.name.replace(/[^A-Za-z0-9_.-]/g, "-")}`.slice(0, 100) },
    },
    summary: { image: facts.image, package_digest: frozen.digest, verifier_timeout_sec: facts.verifierTimeout, mounts: mounts.map((mount) => ({ source: mount.source, target: mount.target })) },
  };
}

/**
 * The package a round runs and the limits it is judged by. A batch task's
 * package is a frozen <task>/package/vN; a flow task's is the package Stage03
 * or Stage07 published (artifacts/<question_id>/vN/problems), unchanged since,
 * with the research-loop-v2 protocol of its configuration.
 */
export interface RoundPackage {
  frozen: Frozen;
  rounds: number;
  timeout: number;
  threshold: number;
  /** The revision directory of a flow task (artifacts/<question_id>/vN), relative to the task. */
  revision?: string;
}

export function roundPackage(task: string, version?: number): RoundPackage {
  if (!isFlowTask(task)) {
    if (version === undefined) throw new Error("version is required");
    const file = taskFile(task);
    return { frozen: verifyFrozen(task, version), rounds: file.blind.rounds, timeout: file.blind.timeout_sec, threshold: file.blind.threshold };
  }
  const t = blindTask(task);
  const current = Number(/v(\d+)$/.exec(t.revision)?.[1]);
  if (version !== undefined && version !== current) throw new Error(`v${version} is not the current package; the current one is ${t.revision}`);
  return {
    frozen: { version: current, digest: t.packageSha256, files: {}, frozen_at: "", task_toml: parseToml(join(t.packageRoot, "task.toml")), root: t.packageRoot },
    rounds: t.protocol.max_blind_rounds,
    timeout: t.timeout,
    threshold: t.protocol.analysis_threshold,
    revision: t.revision,
  };
}

/** The round count and threshold a batch is judged by (no package check). */
export function roundLimits(task: string): { rounds: number; threshold: number } {
  if (!isFlowTask(task)) {
    const file = taskFile(task);
    return { rounds: file.blind.rounds, threshold: file.blind.threshold };
  }
  const pkg = roundPackage(task);
  return { rounds: pkg.rounds, threshold: pkg.threshold };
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
  return isFlowTask(task) ? join(serviceDir(task, version), mode) : join(task, "blind", `v${version}`, mode);
}

/** Round directories of a version and mode, in order. */
export function roundDirs(task: string, version: number, mode: "blind" | "oracle"): string[] {
  const root = roundsRoot(task, version, mode);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^round-\d+$/.test(name)).sort().map((name) => join(root, name));
}

export interface RoundResult {
  round: number;
  mode: "blind" | "oracle";
  version: number;
  batch: string;
  status: "running" | "grading" | "scored" | "platform_failure" | "grading_failed";
  reward?: number;
  termination?: string;
  elapsed_sec?: number;
  exit_code?: number | null;
  reason?: string;
  solver_run?: string;
  verifier_run?: string;
  package_digest?: string;
  harness?: string;
  model?: string;
  /** The model account the solver ran on. */
  account?: string;
}

export function roundResult(dir: string): RoundResult | undefined {
  return readJson<RoundResult>(join(dir, "round.json"));
}

/** Start `count` rounds (in parallel) of a frozen version. Platform failures do not use up round numbers. */
export async function startRounds(
  config: QuestionConfig,
  request: { task: string; version: number; mode: "blind" | "oracle"; count?: number; harness?: string; model?: string; effort?: string; sessionId?: string },
  headless: Headless,
): Promise<Record<string, unknown>> {
  const pkg = roundPackage(request.task, request.version);
  const frozen = pkg.frozen;
  const existing = roundDirs(request.task, request.version, request.mode).map((dir) => ({ dir, result: roundResult(dir) }));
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
    const dir = join(roundsRoot(request.task, request.version, request.mode), `round-${String(next).padStart(2, "0")}`);
    const plan = solverSpec(config, request.task, frozen, request.mode, headless, solver);
    const round: RoundRef = { version: request.version, mode: request.mode, batch, index: next, dir };
    const job = await submit(config, { kind: "solver", task: request.task, projectRoot: dir, name: String((plan.spec.scheduling as { name: string }).name), round, summary: plan.summary, ...(request.sessionId !== undefined && { sessionId: request.sessionId }) }, plan.spec);
    const result: RoundResult = {
      round: next, mode: request.mode, version: request.version, batch, status: "running", solver_run: job.runId, package_digest: frozen.digest,
      ...(request.mode === "blind" && { harness: solver.harness, model: solver.model }),
      ...(plan.account !== undefined && { account: plan.account }),
    };
    writeRound(dir, result);
    started.push({ round: next, dir: relative(request.task, dir), solver_run: job.runId });
  }
  return {
    started: true, version: request.version, mode: request.mode, batch, rounds: started, solver,
    next: "The rounds run on the cluster; each is graded in a separate verifier job. End your turn: this session gets one message when every round of this batch is graded. Do not poll.",
  };
}

export function writeRound(dir: string, result: RoundResult): void {
  writeJson(join(dir, "round.json"), result);
}
