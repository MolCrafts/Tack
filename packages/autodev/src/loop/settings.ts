/**
 * An autodev run's arguments, read once: the numbers that steer the loop, and
 * `law`, the rules every worker's prompt starts with.
 */
import type { Item } from "./types.js";

export interface Args {
  target?: string;
  goal?: string;
  oracle?: string;
  mode?: string;
  target_branch?: string;
  /** How many agents work at the same time. */
  agents?: number;
  staff?: number;
  research_ahead?: number;
  merge_batch?: number;
  /** Census rounds; null for no limit: until no gap is left or no new item is found. */
  max_waves?: number | null;
  /** Branches an earlier run verified and did not merge. */
  verified?: Verified[];
  shared_files?: string[];
  areas?: (string | { id: string; name?: string })[];
  max_agents?: number | null;
  min_oracle_speedup?: number | Record<string, number>;
  max_item_attempts?: number;
  require_perf?: boolean;
  min_speedup?: number;
  gpu_min_speedup?: number;
  optimize_rounds?: number;
  max_optimize_rounds?: number;
  min_round_gain?: number;
  stall_waves?: number;
  max_fail_waves?: number;
  backends?: string[];
  allow_build_only?: boolean;
  deliver?: string;
  handoff_label?: string;
  ledger?: string;
  forbidden_commands?: string[];
  branch_prefix?: string;
  compute?: {
    enabled?: boolean;
    local?: boolean;
    image?: string;
    gpus?: number;
    gpu_model?: string;
    cpus?: number;
    memory_gib?: number;
    time_limit_seconds?: number;
    mounts?: { source: string; target: string }[];
    run_root?: string;
  };
  intermediates?: string[];
  verification?: { skill?: string; create?: boolean };
  evidence_root?: string;
  verifiers?: number;
  review?: boolean;
  max_repair_rounds?: number;
  audit_sample?: number;
  feedback?: unknown;
  build_slots?: false | { count?: number; dir?: string; cluster?: string; cpus?: number; memory_gib?: number; whole_machine?: boolean; shared_root?: string; max_cpus?: number };
  law?: string;
  benchmark_rule?: string;
  gap_sources?: string;
  build?: string;
  test?: string;
  backend_commands?: unknown;
}

/** The commit says what was verified: a branch that moved since is worked on again. */
export interface Verified {
  slug: string;
  commit: string;
  title?: string;
  branch?: string;
  worktree?: string;
  area?: string;
  kind?: Item["kind"];
  backends?: string[];
  closes?: string[];
  note?: string;
}

export type Settings = ReturnType<typeof readSettings>;

export function readSettings(a: Args = {}) {
  const target = a.target ?? "this repository";
  const goal = a.goal ?? "close the largest capability, backend or performance gap against the oracle";
  const oracle = a.oracle ?? "the reference implementation named in the project's docs";
  const mode = a.mode === "capability" || a.mode === "perf" ? a.mode : "both";
  const targetBranch = a.target_branch ?? "";
  const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
  const count = (name: "agents" | "staff" | "research_ahead" | "merge_batch"): number | undefined => {
    const value = a[name] ?? undefined;
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(`autodev: ${name} must be a positive whole number, got ${JSON.stringify(value)}`);
    return value;
  };
  // How many agents work at the same time: the one number that sets the scale; unsaid, 16. `staff` (items written
  // at once) is how older argument files said it: it only sets `agents` where that is missing, and never caps it.
  const staff = count("staff");
  // Items kept waiting beyond those at work: below that the next census starts, so that a free place always finds one.
  const planned = count("research_ahead");
  const agents = count("agents") ?? (staff === undefined ? 16 : staff + (planned ?? Math.ceil(staff / 2)) + 4);
  const ahead = planned ?? Math.ceil(agents / 3);
  // Branches one merge round takes together: one build and one test run for all of them.
  const mergeBatch = count("merge_batch") ?? Math.max(8, Math.ceil(agents / 6));
  // Census rounds. A round only refills the pool; after the last one the picked items finish and nothing is retried.
  const maxWaves = a.max_waves === null ? Infinity : clamp(a.max_waves ?? 3, 1, 200);
  // Files many items must add a line to (build lists, registries): exempt from the one-writer rule, additions only.
  const sharedFiles = Array.isArray(a.shared_files) ? a.shared_files.map(String) : [];
  // The parts of the target that must all move forward, e.g. [{ id: "H", name: "Hartree-Fock" }, ...]: work is spread evenly over them.
  const areas = (Array.isArray(a.areas) ? a.areas : []).map((area) => (typeof area === "string" ? { id: area, name: area } : { id: String(area.id), name: String(area.name ?? area.id) }));
  if (areas.some(({ id }) => !/^[\w.-]+$/.test(id)) || new Set(areas.map(({ id }) => id)).size !== areas.length) throw new Error("autodev: areas need distinct ids of letters, digits, dots or dashes");
  const verified = Array.isArray(a.verified) ? a.verified : [];
  for (const one of verified) if (!one?.slug || !/^[0-9a-f]{7,64}$/.test(one.commit ?? "")) throw new Error(`autodev: verified needs a slug and the verified commit, got ${JSON.stringify(one)}`);
  // Agent calls the whole run may make: no limit unless the caller sets one. The census rounds already bound the work, and a
  // run that nears its limit takes fewer and fewer items.
  const maxAgents = a.max_agents == null ? Infinity : Math.max(a.max_agents, 16);
  // How much faster than the oracle each backend must run (t_oracle / t_backend): one number for
  // every backend, or per backend, e.g. {"cpu": 1.2, "cuda": 3, "default": 1.2}. Default 1.2.
  const speedArg = a.min_oracle_speedup;
  const oracleSpeedup = (name: string): number => {
    const speed = typeof speedArg === "number" ? speedArg : (speedArg?.[name] ?? speedArg?.default);
    return typeof speed === "number" ? speed : 1.2;
  };
  const gpuTargets =
    speedArg !== null && typeof speedArg === "object"
      ? [
          ...Object.entries(speedArg)
            .filter(([k, v]) => k !== "cpu" && k !== "default" && typeof v === "number")
            .map(([k, v]) => `${k} ${v}x`),
          `others ${oracleSpeedup("")}x`,
        ].join(", ")
      : `${oracleSpeedup("")}x`;
  const maxItemAttempts = Math.min(Math.max(a.max_item_attempts ?? 4, 1), 10);
  const requirePerf = a.require_perf ?? true;
  const minSpeedup = a.min_speedup ?? 1.05;
  // Without the speed gate a GPU timing is recorded, not judged, unless the caller names a floor.
  const gpuMinSpeedup = a.gpu_min_speedup ?? (requirePerf ? 2.0 : 0);
  const optimizeRounds = Math.min(Math.max(a.optimize_rounds ?? 2, 0), 6);
  const maxOptimizeRounds = Math.min(Math.max(a.max_optimize_rounds ?? 8, optimizeRounds), 12);
  const minRoundGain = a.min_round_gain ?? 1.03;
  const stallWaves = a.stall_waves ?? 2;
  const maxFailWaves = a.max_fail_waves ?? 3;
  const requestedBackends = Array.isArray(a.backends) && a.backends.length > 0 ? a.backends.map(String) : ["cpu", "cuda", "hip", "metal", "sycl"];
  const allowBuildOnly = a.allow_build_only ?? true;
  const deliver = a.deliver === "pr" ? "pr" : "merge";
  const handoffLabel = a.handoff_label ?? "";
  // The ledger lives outside the repository so no branch or PR ever carries it.
  const ledger =
    a.ledger ??
    `<repo>/../.tack-autodev-ledgers/${String(target)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")}.md`;
  const forbidden = Array.isArray(a.forbidden_commands) ? a.forbidden_commands : [];
  const branchPrefix = a.branch_prefix ?? "autodev/";
  // Compute: a backend with no device on this host runs as a Tack compute job:
  // `tack compute` submits it through molq to the cluster Tack registered once
  // (Lavas GPU sandboxes) and records it in this run's session. The workflow
  // holds no credential and names no cluster.
  const c = a.compute ?? {};
  const remoteOn = c.enabled !== false;
  // Tack's rule: compute goes through molq to the registered cluster, CPU work
  // included. Only `compute.local: true` lets a backend with a device on this
  // host build and run here.
  const localOn = !remoteOn || c.local === true;
  const compute = {
    image: c.image ?? "",
    gpus: c.gpus ?? 1,
    gpuModel: c.gpu_model ?? "",
    cpus: c.cpus ?? 16,
    memoryGib: c.memory_gib ?? 64,
    timeLimit: c.time_limit_seconds ?? 7200,
  };
  // Extra read-only inputs every job gets, e.g. pre-fetched build dependencies: [{source, target}].
  const extraMounts = (Array.isArray(c.mounts) ? c.mounts : []).map((m) => ` --mount ${m.source}:${m.target}`).join("");
  const runRoot = c.run_root ?? "<repo>/../.tack-autodev-runs";
  const intermediates =
    Array.isArray(a.intermediates) && a.intermediates.length > 0
      ? a.intermediates
      : ["perf.data*", "*.nsys-rep", "*.ncu-rep", "*.qdrep", "*.sqlite (profiler exports)", "gmon.out", "callgrind.out.*", "massif.out.*", "core", "core.*", "__pycache__/", "*.prof", "benchmark/profiling output the run wrote"];

  // Verification: the project-local skill that says how to launch, check, drive and clean up the
  // target, with a feature map. `verification.skill` names it; else it is discovered or generated.
  const verificationSkill = a.verification?.skill ?? "";
  const createSkill = a.verification?.create !== false;
  const targetSlug = String(target)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  // Evidence outlives worktrees and run directories, so it lives beside the ledger, not in them.
  const evidenceRoot = a.evidence_root ?? `<repo>/../.tack-autodev-evidence/${targetSlug}`;
  const verifiers = Math.min(Math.max(a.verifiers ?? 1, 1), 3);
  const reviewOn = a.review !== false;
  // One round repairs a branch and has it checked again; a census gives every item its own number, up to this one.
  const maxRepairRounds = Math.min(Math.max(a.max_repair_rounds ?? 3, 0), 5);
  const auditSample = Math.max(a.audit_sample ?? 3, 0);
  // The outer loop: issues, PR reviews and documents the census reads besides the oracle.
  const feedback = a.feedback === undefined ? [] : [a.feedback].flat().map((f) => (typeof f === "string" ? f : JSON.stringify(f)));

  // Agents are many, cores are few: heavy commands on this host queue for a slot, and the wait is on record.
  const slots = a.build_slots || {};
  const slotCommand = `tack autodev slot${slots.cluster ? ` --cluster ${slots.cluster} --cpus ${slots.cpus ?? 16}${slots.memory_gib ? ` --memory-gib ${slots.memory_gib}` : ""}` : ""}${slots.count ? ` --slots ${slots.count}` : ""}${slots.dir ? ` --dir ${slots.dir}` : ""} --`;

  let law = `TARGET: ${target}. GOAL: ${goal}. ORACLE: ${oracle}. `;
  law += "Read the repository's own agent rules first (CLAUDE.md, AGENTS.md, .claude/specs/INDEX.md when present) and follow them over anything here. ";
  if (a.law) law += `PROJECT LAW: ${a.law} `;
  if (requirePerf && mode !== "perf")
    law += `ACCEPTANCE: correct is not enough. A capability item is delivered only if, on the same benchmark, threads and input, its CPU path runs at least ${oracleSpeedup("cpu")}x faster than ${oracle} (t_oracle / t_cpu), and every GPU backend that ran beats the CPU path and runs at least its own target faster than ${oracle} (${gpuTargets}). Research and implement for that from the start (algorithm, data layout, library calls, threading). Write speed as "N.NNx faster than" or "N.NNx slower than", never a bare ratio. The workflow judges speed after Verify and spends the Optimize rounds on closing any gap: no step's status depends on speed (Implement, Port, Verify, Optimize and Simplify alike): set status from build, tests and accuracy alone and report the timings in the summary; only the workflow's own speed gate judges speed. `;
  // Speed is judged on a representative system; small correctness decks only prove accuracy.
  const benchmarkRule = a.benchmark_rule ?? "a system of the size and shape real users run (not the small decks that pin correctness), exercising the item's feature";
  // Also where speed decides nothing: the numbers are reported and read.
  law += `BENCHMARK: every speed number comes from a representative benchmark: ${benchmarkRule}. Correctness decks may be tiny; speed decks may not. Give the system size with every number. No fast path, dispatch gate or tuning may apply only to the benchmark's size, shape or component count (e.g. "at most 128 plane waves", "exactly 5 components", "Γ only with one k-point"): every optimization must hold on the general path the feature runs on, or it is rejected. `;
  if (a.gap_sources) law += `GAP SOURCES: ${a.gap_sources}. `;
  if (a.build) law += `BUILD (scoped, never the whole tree): ${a.build}. `;
  if (a.test) law += `TESTS (scoped to what you changed, plus the one regression case you own): ${a.test}. `;
  if (a.backend_commands) law += `PER-BACKEND BUILD/TEST: ${JSON.stringify(a.backend_commands)}. `;
  if (forbidden.length > 0) law += `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}. A green that ran one of these is rejected. `;
  law +=
    "Never commit run logs, Tack job ids, host paths, timing tables, speed verdicts or the autodev ledger to the repository: evidence kept in the repo follows the project's own rules for where results, runners and benchmarks live (put timings and job ids in your summary instead). ";
  law += "ORACLE NUMBERS come from running the oracle offline (a pin script checked into the repo), never from this code's own output. ";
  law +=
    "The oracle fixes the observable and the tolerance, not the method. Start from its algorithm and cite its files and functions; design your own (a different, faster or new algorithm) whenever that beats it or the oracle has none. Document an algorithm of your own where the item's evidence lives: equations, cost, and why it computes the oracle's observable. ";
  law += "Before a step that changed files reports green, run the project's own formatter and linter on them exactly as its merge gate does, and commit the result: a branch that fails there comes back from the merge queue. ";
  law +=
    "When a step cannot finish because another item must be merged first, or because a person must decide, finish and commit all the rest, record the reason in the ledger's ## proposals or ## pending, and return blocked with waits_for naming it: the item is set aside without using up an attempt. ";
  law +=
    "DOCUMENTATION is part of the change, not a later step: a branch that adds or changes behaviour a user sees also updates what users read about it (guide pages, API docs and docstrings, examples, help text), where and in the language the project keeps them: what it does, how to call it, its limits and the backends it runs on, with an example that runs as written. A branch that changes nothing a user sees leaves the docs alone. ";
  law += "Every backend computes the same observable as the CPU path, within the stated tolerance; the CPU path is the in-repo reference for the others. ";
  law += `A GPU backend may use its own algorithm designed for the device (different decomposition, batching, fused kernels, data layout, a different but equivalent formulation) whenever that makes it faster; it must still reproduce the CPU path's results within the tolerance, and the CPU path decides what is right. Document such an algorithm next to the item's evidence.${gpuMinSpeedup > 0 ? ` Every GPU backend must run at least ${gpuMinSpeedup}x faster than the CPU path.` : " Time every GPU backend against the CPU path and report it; no speed is required."} `;
  law += "Never push unless told to in this step, never force, never reset the target branch, never delete a branch that is not fully merged. ";
  law += "DISK: wipe build directories and profiler output you created when your step ends; never delete sources, tests, specs, pins or .git. ";
  if (remoteOn && !localOn) {
    law +=
      "NO LOCAL COMPUTE: never configure, build, test, run the oracle, benchmark or probe hardware on this host, for any backend, CPU included. Every such step is a Tack compute job per REMOTE COMPUTE; on this host you only edit, use git, write run.sh, submit, wait and read results. ";
  }
  if (remoteOn) {
    law +=
      `REMOTE COMPUTE: ${localOn ? "a backend marked remote has no device on this host; run its" : "every backend is remote; run each"} build, tests, accuracy check and timings as Tack compute jobs (\`tack compute\`: molq to Tack's registered Lavas cluster; the job is recorded in this session through $TACK_SESSION_ID, so never pass --session). Recipe: make a run directory ${runRoot}/<slug>-<backend>-<step> (outside the repo, below a root the cluster stages from) and write run.sh there: JOB=$PWD first (the job runs in its own job directory, the only directory staged back); then rsync -a --exclude '/build*/' --exclude '/.git/' /src/ /src-copy/ && cd /src-copy (never copy build directories: they are gigabytes and the copy alone can exhaust the time limit); build, test, benchmark; print results as JSON lines to stdout and write them to "$JOB/results.json". ` +
      `Submit: tack compute submit --label autodev-<slug>-<backend>-<step> --request-key autodev-<slug>-<backend>-<step> --project-root <run directory>${compute.image ? ` --image ${compute.image}` : ""} --gpus ${compute.gpus} --cpus ${compute.cpus} --memory-gib ${compute.memoryGib} --time-limit ${compute.timeLimit} --mount <worktree>:/src --mount <run directory>:/job${extraMounts} --json -- bash /job/run.sh > job.json (omitting --image uses Tack's default image); wait: tack compute wait <id from job.json> --timeout <seconds>; then read stdout, stderr and results.json from <run directory>/.molq/jobs/<ref.run_id from job.json>/ (tack compute logs <id> also prints stdout). Mount sources must lie under the cluster's shared roots. The request key makes a resubmission after a crash find the same job. Never put a credential in run.sh, and never call molq directly. On your own failure or abort: tack compute cancel <id>. Quote the run directory, job id and state in your summary. ` +
      "This recipe replaces any machine, node, cluster, module setup or job script the project's own docs prescribe for a backend (a named GPU node, a site job template): those describe other environments. A backend bootstrap marked remote runs on the device its smoke job saw; target that device's architecture; never report a backend blocked because the docs name different hardware. ";
  }
  if (localOn && a.build_slots !== false)
    law +=
      `BUILD SLOTS: many agents share this host. Start every configure, build, test-suite, oracle and benchmark command with \`${slotCommand}\` (e.g. \`${slotCommand} cargo build\`, or \`${slotCommand} bash -c '...'\` for a sequence); it waits for a free slot and then runs the command unchanged.${slots.cluster ? ` The command runs on ANOTHER MACHINE (${slots.cluster}): the same ${slots.shared_root ?? "repository"} storage, toolchains and your exported environment, but its own /tmp, so a build directory under /tmp exists only there: read it, run its binaries and clean it up with the same prefix. ${slots.whole_machine ? `Every command may use the WHOLE machine: nproc shows all its cores, --cpus only counts how many commands it takes at once. Others use it too, so time a benchmark against its counterpart in alternation (A B A B), never one after the other hours apart.` : `Ask for the CPUs the command uses (--cpus N, before --; default ${slots.cpus ?? 16}, never more than ${slots.max_cpus ?? 64}): they are yours alone and nproc says how many. Time a benchmark with as many as it has threads.`} No device there.` : ""} ` +
      "USE THE CORES: an idle core is lost time. Build with --parallel $(nproc), run test suites with all their workers, and run every step that does not need another's result AT THE SAME TIME (lint, unit tests, binding tests, docs, builds of different targets, each with a build directory and environment of its own), never one after another in a loop. When a command runs long at one core, look what it waits for: a lock, a serial compiler setting, one worker. Report it, with the cause, as a finding. " +
      `Never nest it, never hold a slot while editing or thinking, and give the command the timeout it needs including the wait. `;
  law += `PARALLEL WORK: other agents are changing this repository in their own worktrees right now, sometimes the same files, and every branch is merged with git. Change only the lines your item needs, put new code in files of its own where the layout allows, and never reorder, reformat or tidy code you did not have to change.${sharedFiles.length ? ` SHARED FILES (${sharedFiles.join(", ")}): only add the lines your item needs, next to related ones; never reorder, reformat or rewrite them, because others add to them too.` : ""} `;
  law += "Report outcomes exactly: a step you could not run is blocked with the reason, never green; a backend you could only compile is reported as build-only. ";

  /** Backends named in the arguments are part of the goal. */
  const namedBackends = Array.isArray(a.backends) ? a.backends.map(String) : [];
  return {
    target,
    goal,
    oracle,
    mode,
    targetBranch,
    agents,
    ahead,
    mergeBatch,
    maxWaves,
    verified,
    sharedFiles,
    areas,
    maxAgents,
    oracleSpeedup,
    maxItemAttempts,
    requirePerf,
    minSpeedup,
    gpuMinSpeedup,
    optimizeRounds,
    maxOptimizeRounds,
    minRoundGain,
    stallWaves,
    maxFailWaves,
    requestedBackends,
    allowBuildOnly,
    deliver,
    handoffLabel,
    ledger,
    forbidden,
    branchPrefix,
    remoteOn,
    localOn,
    compute,
    intermediates,
    verificationSkill,
    createSkill,
    evidenceRoot,
    runRoot,
    verifiers,
    reviewOn,
    maxRepairRounds,
    auditSample,
    feedback,
    law,
    namedBackends,
  };
}
