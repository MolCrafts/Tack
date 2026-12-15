export const meta = {
  name: "autodev",
  description: "Autonomous development against a reference: find capability, backend and speed gaps, understand and optimize the algorithm, implement it on CPU, CUDA and other backends, gate on accuracy and speed, merge or hand off as a PR, clean up",
  whenToUse: "Unattended development of a code base that has a reference implementation (Atomiverse vs PySCF, CP2K, LAMMPS, MetalWalls...). Pass target, goal and oracle; backends default to cpu plus whatever GPU toolchain the machine has.",
  phases: [
    { title: "Bootstrap", detail: "branch, ledger, backends this machine can build and run" },
    { title: "Census", detail: "capability, backend and speed gaps vs the oracle, ranked" },
    { title: "Research", detail: "the oracle's algorithm or a better one of our own, its cost, how to make it fast per backend" },
    { title: "Implement", detail: "own worktree: the CPU path first, scoped build" },
    { title: "Port", detail: "each further backend in the same worktree" },
    { title: "Verify", detail: "tests, accuracy vs the oracle, every backend vs CPU, timings" },
    { title: "Optimize", detail: "profile, one change per round, kept only if faster and still exact" },
    { title: "Simplify", detail: "shrink the diff, same commands" },
    { title: "Deliver", detail: "merge into the target branch, or a PR handed to the superagent" },
    { title: "Cleanup", detail: "worktrees, merged branches, builds, profiles and other intermediates" },
    { title: "Ledger", detail: "done / blocked / pending, with numbers" },
  ],
}

// The control flow is deterministic and lives here; every judgement (what the
// gap is, what the oracle does, whether a number is within tolerance of the
// pin) is an agent's, returned through a schema and then gated by this script.

const a = args ?? {}
const target = a.target ?? "this repository"
const goal = a.goal ?? "close the largest capability, backend or performance gap against the oracle"
const oracle = a.oracle ?? "the reference implementation named in the project's docs"
const mode = ["capability", "perf", "both"].includes(a.mode) ? a.mode : "both"
const targetBranch = a.target_branch ?? ""
const staff = Math.min(Math.max(a.staff ?? 2, 1), 8)
const maxWaves = Math.min(Math.max(a.max_waves ?? 3, 1), 30)
const maxAgents = Math.max(a.max_agents ?? 200, 16)
// How much faster than the oracle each backend must run (t_oracle / t_backend): one number for
// every backend, or per backend, e.g. {"cpu": 1.2, "cuda": 3, "default": 1.2}. Default 1.2.
const speedArg = a.min_oracle_speedup
const oracleSpeedup = (name) =>
  typeof speedArg === "number" ? speedArg : typeof speedArg?.[name] === "number" ? speedArg[name] : typeof speedArg?.default === "number" ? speedArg.default : 1.2
const gpuTargets = speedArg !== null && typeof speedArg === "object"
  ? [...Object.entries(speedArg).filter(([k, v]) => k !== "cpu" && k !== "default" && typeof v === "number").map(([k, v]) => `${k} ${v}x`), `others ${oracleSpeedup("")}x`].join(", ")
  : `${oracleSpeedup("")}x`
const maxItemAttempts = Math.min(Math.max(a.max_item_attempts ?? 4, 1), 10)
const requirePerf = a.require_perf ?? true
const minSpeedup = a.min_speedup ?? 1.05
const gpuMinSpeedup = a.gpu_min_speedup ?? 2.0
const optimizeRounds = Math.min(Math.max(a.optimize_rounds ?? 2, 0), 6)
const maxOptimizeRounds = Math.min(Math.max(a.max_optimize_rounds ?? 8, optimizeRounds), 12)
const minRoundGain = a.min_round_gain ?? 1.03
const stallWaves = a.stall_waves ?? 2
const maxFailWaves = a.max_fail_waves ?? 3
const requestedBackends = Array.isArray(a.backends) && a.backends.length > 0 ? a.backends.map(String) : ["cpu", "cuda", "hip", "metal", "sycl"]
const allowBuildOnly = a.allow_build_only ?? true
const deliver = a.deliver === "pr" ? "pr" : "merge"
const handoffLabel = a.handoff_label ?? ""
// The ledger lives outside the repository so no branch or PR ever carries it.
const ledger = a.ledger ?? `<repo>/../.tack-autodev-ledgers/${String(target).toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`
const forbidden = Array.isArray(a.forbidden_commands) ? a.forbidden_commands : []
const branchPrefix = a.branch_prefix ?? "autodev/"
// Compute: a backend with no device on this host runs as a Tack compute job:
// `tack compute` submits it through molq to the cluster Tack registered once
// (Lavas GPU sandboxes) and records it in this run's session. The workflow
// holds no credential and names no cluster.
const c = a.compute ?? {}
const remoteOn = c.enabled !== false
// Tack's rule: compute goes through molq to the registered cluster, CPU work
// included. Only `compute.local: true` lets a backend with a device on this
// host build and run here.
const localOn = !remoteOn || c.local === true
const compute = {
  image: c.image ?? "",
  gpus: c.gpus ?? 1,
  gpuModel: c.gpu_model ?? "",
  cpus: c.cpus ?? 16,
  memoryGib: c.memory_gib ?? 64,
  timeLimit: c.time_limit_seconds ?? 7200,
}
// Extra read-only inputs every job gets, e.g. pre-fetched build dependencies: [{source, target}].
const extraMounts = (Array.isArray(c.mounts) ? c.mounts : []).map((m) => ` --mount ${m.source}:${m.target}`).join("")
const runRoot = c.run_root ?? "<repo>/../.tack-autodev-runs"
const intermediates = Array.isArray(a.intermediates) && a.intermediates.length > 0
  ? a.intermediates
  : ["perf.data*", "*.nsys-rep", "*.ncu-rep", "*.qdrep", "*.sqlite (profiler exports)", "gmon.out", "callgrind.out.*", "massif.out.*", "core", "core.*", "__pycache__/", "*.prof", "benchmark/profiling output the run wrote"]

let agentsUsed = 0
const budgetLeft = () => maxAgents - agentsUsed
const run = async (prompt, opts) => {
  agentsUsed += 1
  return agent(prompt, opts)
}

let law = `TARGET: ${target}. GOAL: ${goal}. ORACLE: ${oracle}. `
law += "Read the repository's own agent rules first (CLAUDE.md, AGENTS.md, .claude/specs/INDEX.md when present) and follow them over anything here. "
if (a.law) law += `PROJECT LAW: ${a.law} `
if (requirePerf && mode !== "perf") law += `ACCEPTANCE: correct is not enough. A capability item is delivered only if, on the same benchmark, threads and input, its CPU path runs at least ${oracleSpeedup("cpu")}x faster than ${oracle} (t_oracle / t_cpu), and every GPU backend that ran beats the CPU path and runs at least its own target faster than ${oracle} (${gpuTargets}). Research and implement for that from the start (algorithm, data layout, library calls, threading). Write speed as "N.NNx faster than" or "N.NNx slower than", never a bare ratio. The workflow judges speed after Verify and spends the Optimize rounds on closing any gap: no step's status depends on speed (Implement, Port, Verify, Optimize and Simplify alike): set status from build, tests and accuracy alone and report the timings in the summary; only the workflow's own speed gate judges speed. `
// Speed is judged on a representative system; small correctness decks only prove accuracy.
const benchmarkRule = a.benchmark_rule ?? "a system of the size and shape real users run (not the small decks that pin correctness), exercising the item's feature"
if (requirePerf) law += `BENCHMARK: every speed number comes from a representative benchmark: ${benchmarkRule}. Correctness decks may be tiny; speed decks may not. No fast path, dispatch gate or tuning may apply only to the benchmark's size, shape or component count (e.g. "at most 128 plane waves", "exactly 5 components", "Γ only with one k-point"): every optimization must hold on the general path the feature runs on, or it is rejected. `
if (a.gap_sources) law += `GAP SOURCES: ${a.gap_sources}. `
if (a.build) law += `BUILD (scoped, never the whole tree): ${a.build}. `
if (a.test) law += `TESTS (scoped to what you changed, plus the one regression case you own): ${a.test}. `
if (a.backend_commands) law += `PER-BACKEND BUILD/TEST: ${JSON.stringify(a.backend_commands)}. `
if (forbidden.length > 0) law += `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}. A green that ran one of these is rejected. `
law += "Never commit run logs, Tack job ids, host paths, timing tables, speed verdicts or the autodev ledger to the repository: evidence kept in the repo follows the project's own rules for where results, runners and benchmarks live (put timings and job ids in your summary instead). "
law += "ORACLE NUMBERS come from running the oracle offline (a pin script checked into the repo), never from this code's own output. "
law += "The oracle fixes the observable and the tolerance, not the method. Start from its algorithm and cite its files and functions; design your own (a different, faster or new algorithm) whenever that beats it or the oracle has none. Document an algorithm of your own where the item's evidence lives: equations, cost, and why it computes the oracle's observable. "
law += "Every backend computes the same observable as the CPU path, within the stated tolerance; the CPU path is the in-repo reference for the others. "
law += `A GPU backend may use its own algorithm designed for the device (different decomposition, batching, fused kernels, data layout, a different but equivalent formulation) whenever that makes it faster; it must still reproduce the CPU path's results within the tolerance, and the CPU path decides what is right. Document such an algorithm next to the item's evidence. Every GPU backend must run at least ${gpuMinSpeedup}x faster than the CPU path. `
law += "Never push unless told to in this step, never force, never reset the target branch, never delete a branch that is not fully merged. "
law += "DISK: wipe build directories and profiler output you created when your step ends; never delete sources, tests, specs, pins or .git. "
if (remoteOn && !localOn) {
  law += "NO LOCAL COMPUTE: never configure, build, test, run the oracle, benchmark or probe hardware on this host, for any backend, CPU included. Every such step is a Tack compute job per REMOTE COMPUTE; on this host you only edit, use git, write run.sh, submit, wait and read results. "
}
if (remoteOn) {
  law += `REMOTE COMPUTE: ${localOn ? "a backend marked remote has no device on this host; run its" : "every backend is remote; run each"} build, tests, accuracy check and timings as Tack compute jobs (\`tack compute\`: molq to Tack's registered Lavas cluster; the job is recorded in this session through $TACK_SESSION_ID, so never pass --session). Recipe: make a run directory ${runRoot}/<slug>-<backend>-<step> (outside the repo, below a root the cluster stages from) and write run.sh there: JOB=$PWD first (the job runs in its own job directory, the only directory staged back); then rsync -a --exclude '/build*/' --exclude '/.git/' /src/ /src-copy/ && cd /src-copy (never copy build directories: they are gigabytes and the copy alone can exhaust the time limit); build, test, benchmark; print results as JSON lines to stdout and write them to "$JOB/results.json". ` +
    `Submit: tack compute submit --label autodev-<slug>-<backend>-<step> --request-key autodev-<slug>-<backend>-<step> --project-root <run directory>${compute.image ? ` --image ${compute.image}` : ""} --gpus ${compute.gpus} --cpus ${compute.cpus} --memory-gib ${compute.memoryGib} --time-limit ${compute.timeLimit} --mount <worktree>:/src --mount <run directory>:/job${extraMounts} --json -- bash /job/run.sh > job.json (omitting --image uses Tack's default image); wait: tack compute wait <id from job.json> --timeout <seconds>; then read stdout, stderr and results.json from <run directory>/.molq/jobs/<ref.run_id from job.json>/ (tack compute logs <id> also prints stdout). Mount sources must lie under the cluster's shared roots. The request key makes a resubmission after a crash find the same job. Never put a credential in run.sh, and never call molq directly. On your own failure or abort: tack compute cancel <id>. Quote the run directory, job id and state in your summary. ` +
    "This recipe replaces any machine, node, cluster, module setup or job script the project's own docs prescribe for a backend (a named GPU node, a site job template): those describe other environments. A backend bootstrap marked remote runs on the device its smoke job saw; target that device's architecture; never report a backend blocked because the docs name different hardware. "
}
law += "Report outcomes exactly: a step you could not run is blocked with the reason, never green; a backend you could only compile is reported as build-only. "

// ── Schemas ──────────────────────────────────────────────────────────────────
const backendSchema = {
  type: "object",
  required: ["name", "toolchain", "device"],
  properties: {
    name: { type: "string" },
    toolchain: { type: "boolean", description: "its compiler/SDK is installed and the project can be configured for it" },
    device: { type: "boolean", description: "a device of this kind is present on this host" },
    remote: { type: "boolean", description: "no local device, but Tack compute (the Lavas cluster) offers one (tests and timings run there)" },
    build: { type: "string", description: "scoped configure+build command for this backend" },
    test: { type: "string", description: "how this backend's tests are selected" },
    notes: { type: "string" },
  },
}
const bootSchema = {
  type: "object",
  required: ["status", "summary", "branch", "backends"],
  properties: {
    status: { type: "string" }, summary: { type: "string" }, branch: { type: "string" }, backends: { type: "array", items: backendSchema },
    cluster: { type: "string", description: "the cluster Tack compute ran the smoke job on ('' if none works)" },
    image: { type: "string", description: "digest-pinned image (repo@sha256:...) with the GPU toolchain, for remote jobs" },
  },
}
const itemSchema = {
  type: "object",
  required: ["slug", "kind", "title", "acceptance"],
  properties: {
    slug: { type: "string", description: "kebab-case id, stable across waves" },
    kind: { type: "string", enum: ["capability", "backend", "perf"] },
    title: { type: "string" },
    rationale: { type: "string" },
    oracle_ref: { type: "string", description: "oracle files/functions that define the behaviour" },
    files: { type: "string", description: "files in this repo likely to change" },
    backends: { type: "array", items: { type: "string" }, description: "backends this item must deliver (backend items: the missing ones)" },
    acceptance: { type: "string", description: "observable + tolerance, and the benchmark + target speedup" },
    benchmark: { type: "string", description: "the representative system (per BENCHMARK, not a correctness deck) and command timed against the oracle" },
    continue_branch: { type: "string", description: "set for unfinished work from an earlier run (ledger ## in_progress, or a kept branch): the branch to continue" },
    continue_why: { type: "string", description: "with continue_branch: where the last attempt stopped" },
  },
}
const censusSchema = {
  type: "object",
  required: ["gaps_remaining", "items", "summary"],
  properties: { gaps_remaining: { type: "integer" }, items: { type: "array", items: itemSchema }, summary: { type: "string" } },
}
const researchSchema = {
  type: "object",
  required: ["status", "algorithm", "oracle_files", "plan"],
  properties: {
    status: { type: "string", enum: ["ok", "blocked"] },
    algorithm: { type: "string", description: "what the oracle computes and how, step by step" },
    complexity: { type: "string", description: "cost in time and memory, and where it goes" },
    oracle_files: { type: "string" },
    plan: { type: "string", description: "steps a worker follows in this repo, CPU path first" },
    optimizations: { type: "string", description: "what makes it fast: algorithmic shortcuts, data layout, batching, the library calls the oracle uses" },
    backend_design: { type: "string", description: "per backend: kernel decomposition, memory layout, transfers, libraries (cuBLAS, cuSOLVER, ...)" },
    pin_command: { type: "string", description: "how to produce the oracle pin offline" },
    risks: { type: "string" },
  },
}
const stageSchema = {
  type: "object",
  required: ["status", "summary"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    worktree_path: { type: "string" },
    branch: { type: "string" },
    head_sha: { type: "string" },
    build_command: { type: "string" },
    test_commands: { type: "string" },
  },
}
const backendResultSchema = {
  type: "object",
  required: ["backend", "built", "ran"],
  properties: {
    backend: { type: "string" },
    built: { type: "boolean" },
    ran: { type: "boolean", description: "tests and timings ran on a device" },
    tests_ok: { type: "boolean" },
    accuracy_ok: { type: "boolean", description: "CPU: vs the oracle pin; others: vs CPU and the pin" },
    max_error: { type: "string" },
    t_s: { type: "number", description: "wall time on the benchmark" },
    t_before_s: { type: "number", description: "same backend on the target branch, built the same way (perf items)" },
    notes: { type: "string" },
  },
}
const verifySchema = {
  type: "object",
  required: ["status", "summary", "test_commands", "backends"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    test_commands: { type: "string" },
    tolerance: { type: "string" },
    t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input" },
    backends: { type: "array", items: backendResultSchema },
    perf_exempt: { type: "boolean" },
    perf_exempt_reason: { type: "string" },
  },
}
const simplifySchema = {
  type: "object",
  required: ["status", "summary"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    test_commands: { type: "string" },
    t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input, timed in this step" },
    backends: { type: "array", items: backendResultSchema, description: "final timings of the simplified branch" },
  },
}
const optimizeSchema = {
  type: "object",
  required: ["status", "summary", "committed"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    hotspot: { type: "string", description: "what the profile showed" },
    change: { type: "string" },
    committed: { type: "boolean" },
    commit: { type: "string" },
    backend: { type: "string" },
    t_before_s: { type: "number" },
    t_after_s: { type: "number" },
    accuracy_ok: { type: "boolean" },
    test_commands: { type: "string" },
  },
}
const deliverSchema = {
  type: "object",
  required: ["status", "summary", "merged", "failed"],
  properties: {
    status: { type: "string" },
    summary: { type: "string" },
    merged: { type: "array", items: { type: "string" }, description: "slugs merged (merge) or opened as PRs (pr)" },
    failed: { type: "array", items: { type: "string" } },
    head: { type: "string" },
    prs: { type: "array", items: { type: "string" }, description: "PR urls, when delivering as PRs" },
  },
}
const simpleSchema = {
  type: "object",
  required: ["status", "summary"],
  properties: { status: { type: "string" }, summary: { type: "string" }, branch: { type: "string" } },
}

// ── Gates (pure; exported shape mirrored in tests) ───────────────────────────
const usedForbidden = (commands) => forbidden.find((needle) => String(commands ?? "").includes(needle))
const green = (r) => r !== null && r !== undefined && r.status === "green"
const byName = (list, name) => (list ?? []).find((b) => b.backend === name)

/** Every required backend built, accuracy held wherever it ran, and build-only backends allowed. */
function accuracyVerdict(required, v) {
  const missing = []
  const notes = []
  for (const name of required) {
    const r = byName(v.backends, name)
    if (r === undefined || r.built !== true) {
      missing.push(`${name} did not build`)
      continue
    }
    if (r.ran !== true) {
      if (name === "cpu" || !allowBuildOnly) missing.push(`${name} did not run`)
      else notes.push(`${name} build-only`)
      continue
    }
    if (r.tests_ok !== true) missing.push(`${name} tests failed`)
    else if (r.accuracy_ok !== true) missing.push(`${name} off by ${r.max_error ?? "?"}`)
  }
  return { ok: missing.length === 0, note: [...missing, ...notes].join("; ") }
}

/** "2.00x faster than X" or "4.00x slower than X" from a speedup (t_reference / t). */
const pace = (speedup, than) => (speedup >= 1 ? `${speedup.toFixed(2)}x faster than ${than}` : `${(1 / speedup).toFixed(2)}x slower than ${than}`)

/** The speed gate: capability work on every backend that ran at least its min_oracle_speedup faster than the oracle; perf work beats the target branch; a GPU that ran must not lose to CPU. */
function speedVerdict(item, required, v) {
  if (v.perf_exempt === true) return { ok: true, note: `perf exempt: ${v.perf_exempt_reason ?? "no reason given"}` }
  const notes = []
  const cpu = byName(v.backends, "cpu")
  const speedup = cpu?.t_s && v.t_oracle_s ? v.t_oracle_s / cpu.t_s : undefined
  if (speedup !== undefined) notes.push(`cpu ${pace(speedup, "oracle")}`)
  for (const name of required.filter((n) => n !== "cpu")) {
    const r = byName(v.backends, name)
    if (r?.ran !== true || !r.t_s || !cpu?.t_s) continue
    const gain = cpu.t_s / r.t_s
    notes.push(`${name} ${pace(gain, "cpu")}`)
    if (gain < gpuMinSpeedup) return { ok: false, note: `${notes.join(", ")}: ${name} below ${gpuMinSpeedup}x faster than cpu` }
  }
  if (item.kind === "perf") {
    const gains = required.map((name) => byName(v.backends, name)).filter((r) => r?.ran && r.t_s && r.t_before_s).map((r) => r.t_before_s / r.t_s)
    if (gains.length === 0) return { ok: false, note: "no before/after timing" }
    const best = Math.max(...gains)
    notes.push(`speedup ${best.toFixed(2)}x`)
    return { ok: best >= minSpeedup, note: notes.join(", ") }
  }
  if (!requirePerf || item.kind === "backend") return { ok: true, note: notes.join(", ") || "untimed (not gated)" }
  if (speedup === undefined) return { ok: false, note: "no CPU timing against the oracle" }
  const needs = [`cpu ${oracleSpeedup("cpu")}x`]
  let ok = speedup >= oracleSpeedup("cpu")
  for (const name of required.filter((n) => n !== "cpu")) {
    const r = byName(v.backends, name)
    if (r?.ran !== true || !r.t_s) continue
    notes.push(`${name} ${pace(v.t_oracle_s / r.t_s, "oracle")}`)
    needs.push(`${name} ${oracleSpeedup(name)}x`)
    if (v.t_oracle_s / r.t_s < oracleSpeedup(name)) ok = false
  }
  return { ok, note: `${notes.join(", ")} (needs ${needs.join(", ")} faster than oracle)` }
}

/** One optimize round counts when it committed, stayed exact and won at least min_round_gain. */
function roundKept(o) {
  if (!green(o) || o.committed !== true) return { keep: false, revert: o?.committed === true, note: o?.summary ?? "failed" }
  if (o.accuracy_ok !== true) return { keep: false, revert: true, note: "accuracy lost" }
  if (!o.t_before_s || !o.t_after_s) return { keep: false, revert: true, note: "untimed" }
  const gain = o.t_before_s / o.t_after_s
  return gain >= minRoundGain ? { keep: true, revert: false, note: `${gain.toFixed(2)}x on ${o.backend ?? "?"}` } : { keep: false, revert: true, note: `only ${gain.toFixed(2)}x` }
}

// ── Bootstrap ────────────────────────────────────────────────────────────────
phase("Bootstrap")
const boot = await run(
  law + `BOOTSTRAP. Report the repository root and the branch work merges into${targetBranch ? ` (requested: ${targetBranch}; it must exist)` : " (the current branch unless the rules name one)"}. ` +
    `Make sure ${ledger} exists (sections ## pending, ## in_progress, ## done, ## blocked; it is outside the repository and is never committed; if the repository tracks an older autodev ledger under .tack/autodev/, copy its content there first). ` +
    (localOn
      ? `Backends: for each of ${JSON.stringify(requestedBackends)}, check whether the toolchain is installed (nvcc / hipcc / xcrun metal / icpx ...) and the project can be configured for it, and whether a device is present (nvidia-smi / rocm-smi / system_profiler ...). Name the scoped build and test command per backend. `
      : `Backends: for each of ${JSON.stringify(requestedBackends)}, check inside ONE Tack compute smoke job (not on this host) whether the image has its toolchain (cmake --version, nvcc --version / hipcc ...) and whether the job sees a device of that kind (nvidia-smi / rocm-smi ...). Report device=false for every backend (nothing runs on this host) and remote=true for each one the job can build and run (cpu: whenever the job ran). Name the scoped build and test command per backend. `) +
(remoteOn && localOn
      ? "Remote compute: if a backend has a toolchain but no device, check that Tack's compute answers (`tack compute list`; it fails when no cluster is registered: then the backend is build-only and you say so). " +
        `Image: ${compute.image ? `use ${compute.image}` : "Tack's default image (omit --image)"}. ` +
        "Then submit one smoke job (the recipe in REMOTE COMPUTE, running only the device query, e.g. nvidia-smi, without copying /src) and wait for it: only a job that saw the device makes the backend remote=true. Report the job's cluster and image. "
      : remoteOn
        ? `Image: ${compute.image ? `use ${compute.image}` : "Tack's default image (omit --image)"}. The smoke job follows the recipe in REMOTE COMPUTE but only queries toolchains and devices, without copying /src; \`tack compute list\` failing means no cluster is registered: then report status blocked. Report the job's cluster and image. `
        : "") +
    "List leftover worktrees and branches under " + branchPrefix + " from earlier runs (do not remove them). Return status, summary, branch, backends.",
  { label: "bootstrap", schema: bootSchema },
)
if (boot === null || boot.status === "blocked") return { status: "blocked", summary: boot?.summary ?? "bootstrap failed" }
const branch = boot.branch || targetBranch || "the current branch"
const usable = (boot.backends ?? []).filter((b) => requestedBackends.includes(b.name) && b.toolchain === true && ((localOn && b.device === true) || (remoteOn && b.remote === true) || (allowBuildOnly && b.name !== "cpu")))
if (remoteOn && !compute.image && boot.image) compute.image = boot.image
const where = (b) => (localOn && b.device === true ? "local" : remoteOn && (b.remote === true || (!localOn && b.name === "cpu")) ? "remote" : "build-only")
if (!usable.some((b) => b.name === "cpu")) usable.unshift({ name: "cpu", toolchain: true, device: localOn, remote: !localOn })
const usableNames = usable.map((b) => b.name)
const runnable = usable.filter((b) => where(b) !== "build-only").map((b) => b.name)
const remote = usable.filter((b) => where(b) === "remote").map((b) => b.name)
const remoteNote = remote.length > 0 ? ` REMOTE BACKENDS (Tack compute, image ${compute.image || "Tack's default"}): ${remote.join(", ")} — their tests and timings run as Tack compute jobs per REMOTE COMPUTE; t_s for them is measured inside the job, and CPU numbers compared with them must come from the same job.` : ""
log(`target ${target}, ${deliver} into ${branch}, backends ${usable.map((b) => `${b.name} (${where(b)})`).join(", ")}, staff ${staff}, waves ≤ ${maxWaves}`)

const landed = []
const blocked = []
// Unfinished items with a kept branch: the next wave continues them before taking new work.
let carry = []
const attempts = {}
let wave = 0
let lastGaps = -1
let noWork = 0
let failStreak = 0
let stop = "max_waves"

while (wave < maxWaves) {
  if (budgetLeft() < 4 + staff * (6 + optimizeRounds + usableNames.length)) {
    stop = "budget"
    break
  }
  wave += 1
  const w = `w${wave}`

  // ── Census ─────────────────────────────────────────────────────────────────
  phase("Census")
  const continuing = carry.slice(0, staff)
  const skip = [...landed, ...blocked.map((b) => b.slug), ...carry.map((c) => c.item.slug)]
  const census = await run(
    law + `GAP CENSUS wave ${wave} on ${branch}. Compare ${oracle} (and the gap sources) with this tree as it is now. Backends here: ${JSON.stringify(usableNames)} (${runnable.join(", ")} can run). ` +
      (mode === "capability" ? "Capability and backend gaps only. " : mode === "perf" ? "Performance gaps only: hot paths slower than the oracle on the same system; profile before ranking. " : "Capability gaps (the oracle can, this code cannot), backend gaps (works on CPU, missing on a usable backend) and performance gaps (far slower than the oracle); profile before ranking perf. ") +
      `A foothold is not a closed capability. Read ${ledger}: its pending and blocked entries are candidates; entries under ## in_progress are unfinished work from an earlier run: return them in items first (they count toward your picks), with continue_branch (the kept branch) and continue_why (where it stopped); do not repeat: ${skip.length ? skip.join(", ") : "none"}. ` +
      (continuing.length ? `This wave already continues ${continuing.map((c) => `${c.item.slug} (branch ${c.branch}: ${c.why})`).join("; ")}; keep them at the top of pending as in progress. ` : "") +
      `Pick at most ${staff - continuing.length} independent items (none touching the files those continuations own) (different files, buildable in parallel), largest value first; give each the backends it must deliver. Rewrite the ## pending section of ${ledger} with the full ranked list and save it (it is outside the repository: commit nothing in this step). ` +
      "gaps_remaining counts every open gap you found, including those you did not pick.",
    { label: `census-${w}`, schema: censusSchema },
  )
  if (census === null && continuing.length === 0) {
    failStreak += 1
    if (failStreak >= maxFailWaves) {
      stop = "census_failed"
      break
    }
    continue
  }
  if (census !== null) lastGaps = census.gaps_remaining
  const fresh = (census?.items ?? []).filter((item) => !skip.includes(item.slug)).slice(0, staff - continuing.length)
  const items = [...continuing.map((c) => ({ ...c.item, continue: c })), ...fresh]
  carry = carry.slice(continuing.length)
  log(`census ${w}: ${census?.summary ?? "census failed"} (gaps ${lastGaps}, taking ${items.map((i) => (i.continue ? `${i.slug} (continued)` : i.slug)).join(", ") || "none"})`)
  if (items.length === 0) {
    noWork += 1
    if (lastGaps === 0) {
      stop = "no_gaps"
      break
    }
    if (noWork >= stallWaves) {
      stop = "census_stalled"
      break
    }
    continue
  }
  noWork = 0

  // ── Research → Implement → Port → Verify → Optimize → Simplify, per item ──
  const results = await pipeline(
    items,
    async (_prev, item) => {
      const required = ["cpu", ...(item.backends ?? usableNames).filter((n) => n !== "cpu" && usableNames.includes(n))]
      if (item.continue) return { item, required, research: item.continue.research }
      const found = await run(
        law + `RESEARCH ${item.slug} (${item.kind}): ${item.title}. Acceptance: ${item.acceptance}. Backends to deliver: ${required.join(", ")}. ` +
          `Understand how ${oracle} does it: open its source (${item.oracle_ref ?? "locate it"}), name the files and functions, and explain the algorithm step by step with its cost. ` +
          "Then say how to make it fast: algorithmic shortcuts the oracle takes, data layout, batching, the library calls it relies on; and for every non-CPU backend the kernel decomposition, memory layout, host-device transfers and libraries to use. " +
          "If the oracle has no corresponding algorithm, or a better one exists, design it yourself: give the derivation, the cost, and how the pin still checks the same observable. " +
          "Write the plan as the steps a worker follows in this repo (CPU path first), and the offline command that produces the oracle pin. Edit nothing. status=blocked only if the observable itself cannot be pinned against the oracle.",
        { label: `research-${item.slug}`, phase: "Research", schema: researchSchema, capability_mode: "read-only" },
      )
      return { item, required, research: found }
    },
    async (s) => {
      if (s.research === null || s.research.status !== "ok") return { ...s, impl: null }
      const cont = s.item.continue ?? (s.item.continue_branch ? { branch: s.item.continue_branch, why: s.item.continue_why ?? "see the ledger's in_progress entry", attempt: 0 } : undefined)
      const impl = await run(
        law + (cont
          ? `CONTINUE ${s.item.slug} (${s.item.kind}), attempt ${cont.attempt + 1}: check out the existing branch ${cont.branch} in this worktree (never a new branch; merge ${branch} into it first if it moved). The last attempt stopped at: ${cont.why}. Fix exactly that first — a speed shortfall is not a failure here, Optimize works on it after Verify. `
          : `IMPLEMENT ${s.item.slug} (${s.item.kind}) — the CPU path — on a new branch ${branchPrefix}${s.item.slug} from ${branch}. `) +
          `Algorithm: ${s.research.algorithm}. Oracle sources: ${s.research.oracle_files}. Plan: ${s.research.plan}. Make it fast from the start: ${s.research.optimizations ?? "follow the oracle's layout"}. ` +
          `Write or update the spec first if the rules ask for one. Implement, add the unit tests for exactly this change, ${s.item.kind === "perf" ? "keep results bit-for-bit or within the existing tolerance, " : `add the oracle pin (${s.research.pin_command ?? "offline"}) and its regression case, `}` +
          "structure the code so the other backends plug in behind the same interface, build only the targets you touched, and commit on the branch. status=green only if that scoped build succeeded (speed does not decide status here); put the exact build command in build_command. Return worktree_path, branch and head_sha.",
        { label: `impl-${s.item.slug}`, phase: "Implement", schema: stageSchema, isolation: "worktree" },
      )
      return { ...s, impl }
    },
    async (s) => {
      if (!green(s.impl) || !s.impl.worktree_path) return { ...s, ports: [] }
      const ports = []
      for (const name of s.required.filter((n) => n !== "cpu")) {
        const spec = usable.find((b) => b.name === name)
        const p = await run(
          law + `PORT ${s.item.slug} to ${name} in worktree ${s.impl.worktree_path} (branch ${s.impl.branch}); cd there for every command. ` +
            `Design: ${s.research.backend_design ?? "follow the CPU path's interface"}. Build: ${spec?.build ?? "the project's " + name + " configuration"}. ` +
            `Implement the ${name} path behind the CPU path's interface, with a test that compares it with the CPU path on the same input. Do not just transliterate the CPU loops: design for the device (an algorithm of its own is allowed), aiming at ${gpuMinSpeedup}x faster than the CPU path; the CPU path's results are the reference. ` +
            (spec && where(spec) === "local" ? `Build it and run that test on the ${name} device. ` : spec && where(spec) === "remote" ? (localOn ? `No ${name} device here: compile locally if the toolchain allows, then build and run that test as a Tack compute job (REMOTE COMPUTE).${remoteNote} ` : `Build it and run that test as a Tack compute job (REMOTE COMPUTE), never on this host.${remoteNote} `) : `No ${name} device anywhere: build it (compile and link must pass) and say the test is untested on device. `) +
            "Commit on the branch. status=green only if it built" + (spec && where(spec) !== "build-only" ? " and its test passed" : "") + "; being slower than the CPU path is not a failure here (Optimize closes that gap), report the timing in the summary.",
          { label: `port-${s.item.slug}-${name}`, phase: "Port", schema: stageSchema },
        )
        ports.push({ backend: name, result: p })
        if (!green(p)) break
      }
      return { ...s, ports }
    },
    async (s) => {
      if (!green(s.impl) || s.ports.some((p) => !green(p.result))) return { ...s, verify: null }
      const v = await run(
        law + `VERIFY ${s.item.slug} in worktree ${s.impl.worktree_path} (branch ${s.impl.branch}); cd there for every command. Backends: ${s.required.join(", ")} (devices: ${runnable.join(", ") || "cpu only"}). ` +
          "1) Run only the unit tests this branch added or changed, and the one regression case it owns, on every backend that has a device. " +
          `2) Accuracy: CPU against the offline ${oracle} pin; every other backend that ran against the CPU path and the pin; within the tolerance already used for that observable (${s.item.acceptance}); report max_error per backend and the tolerance. ` +
          `3) Speed: on ${s.item.benchmark ?? "the item's benchmark"}, time every backend that ran and ${oracle} with the same threads and input (best of 3, warm); report t_s per backend and t_oracle_s${s.item.kind === "perf" ? `, and t_before_s per backend on ${branch} built the same way` : ""}. perf_exempt only when timing cannot mean anything (say why). ` +
          remoteNote + " A backend that ran nowhere: built=true, ran=false. Fix nothing in this step. status=green only if every test that ran passed and accuracy held; slow timings never make it red (Optimize comes next). Put every command in test_commands. Wipe build directories you made only after timing.",
        { label: `verify-${s.item.slug}`, phase: "Verify", schema: verifySchema },
      )
      return { ...s, verify: v }
    },
    async (s) => {
      if (!green(s.verify)) return { ...s, rounds: [] }
      const acc = accuracyVerdict(s.required, s.verify)
      if (!acc.ok) return { ...s, rounds: [], rejected: `accuracy: ${acc.note}` }
      const bad = usedForbidden(s.verify.test_commands)
      if (bad !== undefined) return { ...s, rounds: [], rejected: `verify ran a forbidden command: ${bad}` }
      const rounds = []
      let misses = 0
      let cpuT = byName(s.verify.backends, "cpu")?.t_s
      const tOracle = s.verify.t_oracle_s
      const gpuT = Object.fromEntries(s.required.filter((n) => n !== "cpu").map((n) => [n, byName(s.verify.backends, n)]).filter(([, r]) => r?.ran === true && r.t_s).map(([n, r]) => [n, r.t_s]))
      // Below the speed gate (CPU vs oracle, or a GPU losing to CPU) the item keeps optimizing past optimize_rounds, up to max_optimize_rounds.
      const cpuBehind = () => requirePerf && s.item.kind === "capability" && s.verify.perf_exempt !== true && !(cpuT && tOracle && tOracle / cpuT >= oracleSpeedup("cpu"))
      const gpuOracle = requirePerf && s.item.kind === "capability" && tOracle
      const gpuBehind = () => (s.verify.perf_exempt === true || !cpuT ? [] : Object.entries(gpuT).filter(([n, t]) => cpuT / t < gpuMinSpeedup || (gpuOracle && tOracle / t < oracleSpeedup(n))))
      const behind = () => cpuBehind() || gpuBehind().length > 0
      for (let round = 1; (round <= optimizeRounds || (behind() && round <= maxOptimizeRounds)) && budgetLeft() > staff * 3; round += 1) {
        const target =
          (cpuBehind() ? `SPEED TARGET: the CPU path must run at least ${oracleSpeedup("cpu")}x faster than ${oracle}; it is now ${cpuT && tOracle ? pace(tOracle / cpuT, oracle) : "untimed against it"}. Work on the CPU path until it is. ` : "") +
          gpuBehind().map(([n, t]) => `SPEED TARGET: the ${n} path must run at least ${gpuMinSpeedup}x faster than the CPU path${gpuOracle ? ` and ${oracleSpeedup(n)}x faster than ${oracle}` : ""}; it is now ${pace(cpuT / t, "cpu")}${gpuOracle ? ` and ${pace(tOracle / t, oracle)}` : ""}. Work on the ${n} path until it is. `).join("")
        const o = await run(
          law + `OPTIMIZE ${s.item.slug} round ${round} in worktree ${s.impl.worktree_path}; cd there. Backends that run here: ${s.required.filter((n) => runnable.includes(n)).join(", ")}. ${target}` +
            `Profile the benchmark (${s.item.benchmark ?? "the item's benchmark"}) on the backend where it matters most, find the hotspot, and make ONE change aimed at it (ideas: ${s.research.optimizations ?? "the oracle's own tricks"}). ` +
            `${remoteNote} Re-run exactly these commands: ${s.verify.test_commands}. Time the benchmark before and after on that backend (best of 3, warm). ` +
            `Commit only if the tests pass and accuracy holds; then report committed=true with the commit, t_before_s, t_after_s, backend, accuracy_ok. If the change does not help, discard it (git checkout -- . and remove new files) and report committed=false. Wipe profiler output you wrote. Earlier rounds: ${JSON.stringify(rounds.map((r) => r.note))}.`,
          { label: `optimize-${s.item.slug}-${round}`, phase: "Optimize", schema: optimizeSchema },
        )
        const kept = roundKept(o)
        if (kept.revert && o?.commit) {
          await run(law + `REVERT in worktree ${s.impl.worktree_path}: git revert --no-edit ${o.commit} (the optimize round did not qualify: ${kept.note}), then rerun ${s.verify.test_commands}. Return status and summary.`, { label: `revert-${s.item.slug}-${round}`, phase: "Optimize", schema: simpleSchema })
        }
        rounds.push({ round, kept: kept.keep, note: kept.note })
        const tuned = String(o?.backend ?? "").toLowerCase()
        if (kept.keep && o.t_after_s && tuned === "cpu") cpuT = o.t_after_s
        else if (kept.keep && o.t_after_s && tuned in gpuT) gpuT[tuned] = o.t_after_s
        misses = kept.keep ? 0 : misses + 1
        if (misses >= (behind() ? 3 : 2)) break
      }
      return { ...s, rounds }
    },
    async (s) => {
      if (!green(s.verify) || s.rejected) return { ...s, simplify: null }
      const simp = await run(
        law + `SIMPLIFY ${s.item.slug} in worktree ${s.impl.worktree_path}: only the diff of ${s.impl.branch} against ${branch}. ` +
          "Remove duplication across backends (shared host code, one interface), pass-through wrappers, dead parameters, debug output and leftover profiling hooks; keep behaviour. Re-run exactly these commands and nothing else, then time the benchmark once more on every backend that runs: " + s.verify.test_commands + "." + remoteNote + " Commit. status=green only if they pass; slow timings never make it red. Then time the benchmark on every backend that runs and the oracle, same threads and input, best of 3 warm: report backends (t_s each) and t_oracle_s. These final timings decide the speed gate.",
        { label: `simplify-${s.item.slug}`, phase: "Simplify", schema: simplifySchema },
      )
      const timed = simp?.t_oracle_s && byName(simp.backends, "cpu")?.t_s ? { ...s.verify, t_oracle_s: simp.t_oracle_s, backends: simp.backends } : s.verify
      const speed = speedVerdict(s.item, s.required, timed)
      return { ...s, simplify: simp, speed }
    },
  )

  const greens = []
  for (const r of results) {
    if (r === null) continue
    const failedPort = (r.ports ?? []).find((p) => !green(p.result))
    const why =
      r.research === null ? "research failed" :
      r.research.status !== "ok" ? `research blocked: ${r.research.plan}` :
      !green(r.impl) ? `implement: ${r.impl?.summary ?? "failed"}` :
      failedPort ? `port ${failedPort.backend}: ${failedPort.result?.summary ?? "failed"}` :
      !green(r.verify) ? `verify: ${r.verify?.summary ?? "failed"}` :
      r.rejected ?? (!green(r.simplify) || usedForbidden(r.simplify.test_commands) ? `simplify: ${r.simplify?.summary ?? "failed"}` : !r.speed.ok ? `speed gate: ${r.speed.note}` : undefined)
    const acc = r.verify ? accuracyVerdict(r.required, r.verify) : { note: "" }
    const kept = r.impl?.branch ?? r.item.continue?.branch ?? r.item.continue_branch ?? null
    attempts[r.item.slug] = (attempts[r.item.slug] ?? 0) + 1
    // Work left on a kept branch is unfinished, not blocked: iterate on it next wave, up to max_item_attempts.
    const again = why !== undefined && kept !== null && r.research?.status === "ok" && attempts[r.item.slug] < maxItemAttempts
    if (why === undefined) greens.push({ slug: r.item.slug, kind: r.item.kind, branch: r.impl.branch, worktree: r.impl.worktree_path, backends: r.required, speed: r.speed.note, accuracy: acc.note || "exact", optimize: r.rounds.map((o) => o.note) })
    else if (again) carry.push({ item: Object.fromEntries(Object.entries(r.item).filter(([k]) => k !== "continue")), branch: kept, why, research: r.research, attempt: attempts[r.item.slug], wave })
    else blocked.push({ slug: r.item.slug, wave, why: kept !== null && r.research?.status === "ok" && attempts[r.item.slug] > 1 ? `${why} (gave up after ${attempts[r.item.slug]} attempts)` : why, branch: kept })
    log(`${r.item.slug}: ${why === undefined ? `green (${r.speed.note}${acc.note ? `; ${acc.note}` : ""})` : again ? `continues next wave (attempt ${attempts[r.item.slug]}/${maxItemAttempts}): ${why}` : why}`)
  }

  // ── Deliver ────────────────────────────────────────────────────────────────
  let merged = []
  if (greens.length > 0) {
    phase("Deliver")
    const prompt = deliver === "merge"
      ? `MERGE wave ${wave} into ${branch}, one branch at a time with git merge --no-ff, in this order: ${JSON.stringify(greens)}. After each merge rebuild only the touched targets (every backend that builds here) and rerun that branch's own tests; on a conflict or a red, abort that merge (git merge --abort or reset to the commit before it, never past it) and list it in failed. No push. Leave worktree removal to Cleanup.`
      : `OPEN PULL REQUESTS for wave ${wave}: for each of ${JSON.stringify(greens)}, rebase nothing; push its branch to origin (this step may push those branches, never ${branch}) and open a PR into ${branch} with gh: title from the slug, body with the accuracy, speed and optimize notes given here and the backends that are build-only.${handoffLabel ? ` Add the label ${handoffLabel} to each PR so the superagent takes over CI fixes and review replies.` : ""} List opened slugs in merged and their URLs in prs; a branch that would not push or open goes in failed.`
    const m = await run(law + prompt, { label: `deliver-${w}`, schema: deliverSchema })
    merged = m?.merged ?? []
    for (const slug of m?.failed ?? []) blocked.push({ slug, wave, why: deliver === "merge" ? "merge failed" : "PR failed" })
    landed.push(...merged)
    if (m?.prs?.length) log(`PRs: ${m.prs.join(" ")}`)
  }
  const carried = carry.filter((c) => c.wave === wave)
  failStreak = merged.length > 0 || carried.length > 0 ? 0 : failStreak + 1

  // ── Cleanup (always) ─────────────────────────────────────────────────────
  phase("Cleanup")
  const slugs = items.map((i) => i.slug)
  await run(
    law + `CLEANUP wave ${wave}. Items: ${JSON.stringify(slugs)}; ${deliver === "merge" ? "merged" : "opened as PRs (keep their branches)"}: ${JSON.stringify(merged)}. ` +
      `1) For each worktree of these items (git worktree list): wipe its build directories (every backend's), then git worktree remove it. ` +
      (deliver === "merge" ? `2) git branch -d ${branchPrefix}<slug> only for merged ones (never -D); keep unmerged branches for a later wave. ` : "2) Keep every branch (PRs and blocked items need them). ") +
      `3) In the main checkout, remove untracked intermediates this wave produced: build directories, and files matching ${JSON.stringify(intermediates)} — list them with git status --ignored --porcelain first and delete only untracked or ignored paths, never a tracked file. 4) git worktree prune. ${remote.length > 0 ? `5) For every compute job of these items still live (job.json under ${runRoot}/<slug>-*), tack compute cancel <id>; keep each results.json and the summary of stdout/stderr in the ledger notes, then delete those run directories. ` : ""}No feature work. Return status and summary with the space freed.`,
    { label: `cleanup-${w}`, schema: simpleSchema },
  )

  // ── Ledger ─────────────────────────────────────────────────────────────────
  phase("Ledger")
  await run(
    law + `LEDGER wave ${wave}. Update ${ledger}: move ${JSON.stringify(merged)} to ## done with the date and their notes ${JSON.stringify(greens.filter((g) => merged.includes(g.slug)).map((g) => ({ slug: g.slug, backends: g.backends, speed: g.speed, accuracy: g.accuracy, optimize: g.optimize })))}; ` +
      `record ${JSON.stringify(blocked.filter((b) => b.wave === wave))} under ## blocked with the reason and the kept branch; ` +
      (carried.length ? `put ${JSON.stringify(carried.map((c) => ({ slug: c.item.slug, branch: c.branch, attempt: c.attempt, why: c.why })))} under ## in_progress (unfinished, continued next wave on the kept branch, with the numbers so far), never under blocked; ` : "") +
      `a build-only backend stays under ## pending as "verify <slug> on <backend> hardware"; for remote backends note the compute job id and state; leave the rest of ## pending as the census wrote it minus what moved. ` +
      `If the project keeps a roadmap row for a merged item, flip it there too and commit only that file as "chore(autodev): wave ${wave}"; ${deliver === "pr" ? "items opened as PRs are not merged yet, so flip nothing for them; " : ""}the ledger itself is outside the repository and is never committed. Return status and summary.`,
    { label: `ledger-${w}`, schema: simpleSchema },
  )

  if (failStreak >= maxFailWaves) {
    stop = "fail_streak"
    break
  }
}

return {
  status: stop,
  target,
  branch,
  deliver,
  backends: usable.map((b) => ({ name: b.name, where: where(b) })),
  compute: remote.length > 0 ? { image: compute.image } : null,
  waves: wave,
  landed,
  blocked,
  unfinished: carry.map((c) => ({ slug: c.item.slug, branch: c.branch, attempt: c.attempt, why: c.why })),
  gaps_remaining: lastGaps,
  agents_used: agentsUsed,
  ledger,
}
