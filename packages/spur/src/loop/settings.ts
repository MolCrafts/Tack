/**
 * A spur run's arguments, read once: the numbers that steer the loop, and
 * `law`, the rules every worker's prompt starts with.
 */
import { buildSpec, type MolqClient } from "@tack/compute";
import { WORK_ROOT } from "@tack/devkit";
import type { BacklogArg } from "../backlog/backlog.js";
import type { Efforts } from "../core/effort.js";
import type { Checkout } from "../checkout.js";
import { type ChiefTarget, chiefTarget } from "./chief-git.js";
import type { Item } from "./types.js";

/** Agents at the same time when nobody says how many. */
export const AGENTS = 16;

/** Minutes between two reports a run gives of itself. */
const REPORT_EVERY = 15;

/** Minutes between two reports of the chief of staff. */
const CHIEF_EVERY = 120;

export interface Args {
  target?: string;
  goal?: string;
  oracle?: string;
  mode?: string;
  target_branch?: string;
  /** Minutes between two reports the run writes to its log; 0 for none. */
  report_every?: number;
  /** Minutes between two reports of the chief of staff to the person who started the run (120); 0: only at the end. */
  chief_every?: number;
  chief_change?: ChiefTarget;
  /** How many agents work at the same time. */
  agents?: number;
  research_ahead?: number;
  merge_batch?: number;
  /**
   * How finished branches get into the target branch (./trunk.ts). `check` is the quick check, run in a worktree with
   * TACK_BASE set to the commit it left the target at; `suites` are the complete tests, run on the target branch after the
   * merges, all at once. Exit code 0 is a pass. Without them, one agent per round merges and tests.
   */
  merge?: { check: string; suites: string[] };
  /** A new capability is merged as soon as its CPU path is done; its other backends are an item of their own after that. */
  cpu_first?: boolean;
  /** false: the target branch takes no tooling for the loop itself, so none is written. */
  tooling?: boolean;
  /** false: finish only what was begun. No census, nothing nobody has worked on yet, no follow-up of what is merged. */
  new_items?: boolean;
  /** How often branches may conflict in one file before splitting it becomes an item (6). */
  split_after?: number;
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
  /** false: an item held to a speed goes through Simplify and Optimize, instead of the short way in which its author answers for the speed. */
  speed_beside?: boolean;
  min_round_gain?: number;
  stall_waves?: number;
  max_fail_waves?: number;
  backends?: string[];
  allow_build_only?: boolean;
  deliver?: string;
  ledger?: string;
  forbidden_commands?: string[];
  branch_prefix?: string;
  compute?: {
    /** Default: the cluster Tack registered. */
    cluster?: string;
    /** Several clusters with one machine each: every item keeps to one of them, chosen by its slug, so its builds stay there. */
    clusters?: string[];
    enabled?: boolean;
    /** GPUs in use at once, as the person who started the run said (../gpus.ts). */
    gpu_budget?: number;
    local?: boolean;
    gpus?: number;
    cpus?: number;
    memory_gib?: number;
    time_limit_seconds?: number;
  };
  intermediates?: string[];
  /** The repository's own skill that says how the target is launched, driven and checked. */
  verification?: { skill?: string };
  evidence_root?: string;
  verifiers?: number;
  review?: boolean;
  max_repair_rounds?: number;
  audit_sample?: number;
  feedback?: unknown;
  /** The machine that takes heavy commands as molq jobs, where work runs on this host at all. */
  build_slots?: { cluster: string; cpus?: number; memory_gib?: number; time_limit_seconds?: number; whole_machine?: boolean; shared_root?: string; max_cpus?: number };
  /** Where the items wait to be taken (../backlog/backlog.ts): the run's own ledger, or one that several people's runs share. */
  backlog?: BacklogArg;
  law?: string;
  benchmark_rule?: string;
  gap_sources?: string;
  build?: string;
  test?: string;
  backend_commands?: unknown;
  /** How hard the agents think (../core/effort.ts). */
  effort?: Partial<Efforts>;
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

/** The form of a job without any size in it: cores and memory are the coordinator's to say. */
const sized = (spec: Record<string, unknown>): Record<string, unknown> => ({ ...spec, resources: { ...(spec.resources as object), cpus_per_task: "<cpus>", memory_bytes: "<memory_gib * 1024^3>" } });

export function readSettings(a: Args = {}, molq: MolqClient = { command: "molq" }, checkout: Pick<Checkout, "name" | "key"> = { name: "this-repository", key: "0" }) {
  const target = a.target ?? "this repository";
  const goal = a.goal ?? "close the largest capability, backend or performance gap against the oracle";
  const oracle = a.oracle ?? "the reference implementation named in the project's docs";
  const mode = a.mode === "capability" || a.mode === "perf" ? a.mode : "both";
  const targetBranch = a.target_branch ?? "";
  const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);
  const count = (name: "agents" | "research_ahead" | "merge_batch"): number | undefined => {
    const value = a[name] ?? undefined;
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(`spur: ${name} must be a positive whole number, got ${JSON.stringify(value)}`);
    return value;
  };
  // How many agents work at the same time: the one number that sets the scale; unsaid, 16.
  const agents = count("agents") ?? AGENTS;
  // Items kept waiting beyond those at work: below that the next census starts, so that a free place always finds one.
  const ahead = count("research_ahead") ?? Math.ceil(agents / 3);
  // Branches one merge round takes together: one build and one test run for all of them.
  const mergeBatch = count("merge_batch") ?? Math.max(8, Math.ceil(agents / 6));
  const merge = a.merge;
  if (merge !== undefined && (typeof merge.check !== "string" || merge.check === "" || !Array.isArray(merge.suites) || merge.suites.length === 0 || merge.suites.some((one) => typeof one !== "string" || one === ""))) throw new Error("spur: merge needs a check command and at least one command in suites");
  // Conflicts in one file, after which splitting it becomes an item.
  const splitAfter = Math.max(a.split_after ?? 6, 2);
  // Census rounds. A round only refills the pool; after the last one the picked items finish and nothing is retried.
  const maxWaves = a.max_waves === null ? Infinity : clamp(a.max_waves ?? 3, 1, 200);
  // Files many items must add a line to (build lists, registries): exempt from the one-writer rule, additions only.
  const sharedFiles = Array.isArray(a.shared_files) ? a.shared_files.map(String) : [];
  // The parts of the target that must all move forward, e.g. [{ id: "H", name: "Hartree-Fock" }, ...]: work is spread evenly over them.
  const areas = (Array.isArray(a.areas) ? a.areas : []).map((area) => (typeof area === "string" ? { id: area, name: area } : { id: String(area.id), name: String(area.name ?? area.id) }));
  if (areas.some(({ id }) => !/^[\w.-]+$/.test(id)) || new Set(areas.map(({ id }) => id)).size !== areas.length) throw new Error("spur: areas need distinct ids of letters, digits, dots or dashes");
  const verified = Array.isArray(a.verified) ? a.verified : [];
  for (const one of verified) if (!one?.slug || !/^[0-9a-f]{7,64}$/.test(one.commit ?? "")) throw new Error(`spur: verified needs a slug and the verified commit, got ${JSON.stringify(one)}`);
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
  const optimizeRounds = Math.min(Math.max(a.optimize_rounds ?? (requirePerf ? 2 : 0), 0), 6);
  // Rounds of work on the speed of one item, over all its attempts: one that still misses its speed then is given up, and the speed asked for stays.
  const maxOptimizeRounds = Math.min(Math.max(a.max_optimize_rounds ?? 3, optimizeRounds), 12);
  const minRoundGain = a.min_round_gain ?? 1.03;
  const stallWaves = a.stall_waves ?? 2;
  const maxFailWaves = a.max_fail_waves ?? 3;
  const requestedBackends = Array.isArray(a.backends) && a.backends.length > 0 ? a.backends.map(String) : ["cpu", "cuda", "hip", "metal", "sycl"];
  const allowBuildOnly = a.allow_build_only ?? true;
  const deliver = a.deliver === "pr" ? "pr" : "merge";
  const targetSlug = String(target)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-");
  // What a run leaves on disk is in the project's .tack/, which git ignores: no branch or PR ever carries it.
  const ledger = a.ledger ?? `<repo>/.tack/spur/ledgers/${targetSlug}.md`;
  /** What each has a brief of its own (./briefs.ts): the areas, or the target as a whole. */
  const fields = areas.length > 0 ? areas : [{ id: targetSlug.replace(/^-+/, "") || "target", name: String(target) }];
  const forbidden = Array.isArray(a.forbidden_commands) ? a.forbidden_commands : [];
  const branchPrefix = a.branch_prefix ?? "spur/";
  // Compute: a backend with no device on this host runs as a molq job:
  // the worker submits it with the molq client. The service behind it holds the
  // scheduler's keys, so no worker does.
  const c = a.compute ?? {};
  const remoteOn = c.enabled !== false;
  // Tack's rule: compute goes through molq, CPU work
  // included. Only `compute.local: true` lets a backend with a device on this
  // host build and run here.
  const localOn = !remoteOn || c.local === true;
  const compute = {
    cluster: c.clusters?.[0] ?? c.cluster ?? molq.cluster ?? "",
    gpus: c.gpus ?? 1,
    cpus: c.cpus ?? 16,
    memoryGib: c.memory_gib ?? 64,
    timeLimit: c.time_limit_seconds ?? 7200,
  };
  const clusters = c.clusters?.length ? [...new Set(c.clusters)] : [compute.cluster].filter(Boolean);
  const spread = clusters.length > 1;
  const intermediates =
    Array.isArray(a.intermediates) && a.intermediates.length > 0
      ? a.intermediates
      : ["perf.data*", "*.nsys-rep", "*.ncu-rep", "*.qdrep", "gmon.out", "callgrind.out.*", "massif.out.*", "*.prof"];

  // Evidence outlives worktrees and run directories, so it lives beside the ledger, not in them.
  const evidenceRoot = a.evidence_root ?? `<repo>/.tack/spur/evidence/${targetSlug}`;
  const verifiers = Math.min(Math.max(a.verifiers ?? 1, 1), 3);
  const reviewOn = a.review !== false;
  // One round repairs the code of a branch and has it checked again. An item that is not right after so many is skipped.
  const maxRepairRounds = Math.min(Math.max(a.max_repair_rounds ?? 2, 0), 5);
  // What a person said here holds; what is left open the chief of staff sets.
  const said = { effort: a.effort?.code !== undefined, rounds: a.max_repair_rounds !== undefined };
  const auditSample = Math.max(a.audit_sample ?? 3, 0);
  // The outer loop: issues, PR reviews and documents the census reads besides the oracle.
  const feedback = a.feedback === undefined ? [] : [a.feedback].flat().map((f) => (typeof f === "string" ? f : JSON.stringify(f)));

  const slots = a.build_slots;
  // Everything a job leaves is in one place, which Tack cleans up.
  const jobRoot = "<repo>/.tack";
  /** Every build directory and scratch file of an item is in <workRoot>/<slug>/ (./finish.ts): of this checkout, and the same one when the run is carried on. */
  const workName = (a.target ? targetSlug : checkout.name.replace(/[^\w.-]+/g, "-")).replace(/^[^a-zA-Z0-9]+/, "").slice(0, 60).replace(/[-.]+$/, "") || "run";
  const workRoot = `${WORK_ROOT}/${workName}-${checkout.key}`;
  const following = `Wait: ${molq.command} job wait --ref '<ref>' --timeout <seconds> (exit 0: succeeded; when it only ran out of time, wait again). State and exit code: ${molq.command} job status --ref '<ref>'. Stop it when you give up: ${molq.command} job cancel --ref '<ref>'.`;
  const output = `its output with ${molq.command} job logs --ref '<ref>' [--stream stdout|stderr|gpu|watchdog] (.result.text)`;

  let law = `TARGET: ${target}. GOAL: ${goal}. ORACLE: ${oracle}. `;
  law += "Read the repository's own agent rules first (CLAUDE.md, AGENTS.md, .claude/specs/INDEX.md when present) and follow them over anything here. ";
  if (a.law) law += `PROJECT LAW: ${a.law} `;
  if (requirePerf && mode !== "perf")
    law += `ACCEPTANCE: correct is not enough. An item that adds a capability or a backend is delivered only if, on the same benchmark, threads and input, its CPU path runs at least ${oracleSpeedup("cpu")}x faster than ${oracle} (t_oracle / t_cpu), and every GPU backend that ran beats the CPU path and runs at least its own target faster than ${oracle} (${gpuTargets}). Research and implement for that from the start (algorithm, data layout, library calls, threading). Write speed as "N.NNx faster than" or "N.NNx slower than", never a bare ratio. Tack judges speed, by the times that Verify takes: no step's status depends on speed, so set status from build, tests and accuracy alone and report the times.${maxOptimizeRounds > 0 ? ` An item gets at most ${maxOptimizeRounds} round${maxOptimizeRounds === 1 ? "" : "s"} of work on its speed; one that misses it then is given up, and the speed asked for is never lowered.` : ""} `;
  // Speed is judged on a representative system; small correctness decks only prove accuracy.
  const benchmarkRule = a.benchmark_rule ?? "an input of the shape real users run (no toy case), exercising the item's feature";
  // Also where speed decides nothing: the numbers are reported and read.
  law +=
    `BENCHMARK: every speed number comes from an input that stands for real use, which here is: ${benchmarkRule}. ` +
    "SIZE: take the SMALLEST input that answers the question, never the largest that still ends. It is large enough as soon as three things hold: what the item adds takes most of the time that is compared; that time stands clear of noise (two runs of one program lie much closer together than the two programs do); and start-up, set-up and special small cases no longer decide it. Begin small with one run of each program, go up only while one of the three is missing, and stop at the first size that has them all. A size the project names is the size; a range or a limit (of seconds, of atoms) is a limit and no goal: take its lower end. " +
    "The size is found ONCE, by whoever writes the benchmark, and stands in the project's entry for it: everybody after that times this size and no other. No second size, no scaling study, no search for the largest case, unless the acceptance asks for one: how the cost grows is read from the algorithm. Where one timing takes longer than the build and the tests of the item together, the input is too large: whoever writes the benchmark looks for a smaller one before going on. Give the size with every number; the tiny decks that pin correctness are no benchmark. " +
    `No fast path, dispatch gate or tuning may apply only to the benchmark's size, shape or component count (e.g. "at most 128 plane waves", "exactly 5 components", "Γ only with one k-point"): every optimization must hold on the general path the feature runs on, or it is rejected. `;
  law +=
    "WHAT IS TIMED is what the item adds. Where the new code is a part of a longer calculation (one force term in a step, one stage of a solver), measure how much of the timed run it takes and say so. When most of the run is work the item did not write (neighbour lists, set-up, the other terms, input and output), a ratio of whole runs hides a slow part behind it and passes nothing: time the part alone on both sides, with the project's own timer for a component and the oracle's own breakdown, and judge that. The benchmark itself compares what it computed with the oracle's numbers for that input and fails when they differ by more than the tolerance: a time without that says nothing, and a new benchmark that lacks it is a problem of kind gate. " +
    "TIMING: a ratio is valid only between times taken in one job on one machine, in alternation, with the same threads, input and convergence thresholds; say how loaded the machine was. HOW OFTEN: run pairs, one run of each program, and look after every pair from the second on. Stop as soon as every pair lies on the same side of the speed that is asked for and further from it than the pairs lie from each other: more runs cannot change that answer. Only a result near that speed needs more pairs, up to the number the project sets; its default number of repeats is that limit, not a duty, so run its benchmark with one repeat at a time. Leave out a first pair that is slower only because it was cold. Report the best time of each program and how many pairs you ran. SAME THREADS: many programs stay on one thread until an option of their own says otherwise, whatever the environment asks for. Switch the oracle's threading on, look how many threads really compute in each program (its own report, or its busy threads) and report them in threads and oracle_threads; times on different numbers are no comparison and do not pass. When the oracle cannot run where the device is, time the CPU path in both places and scale the device's time by the two CPU times. ";
  if (a.gap_sources) law += `GAP SOURCES: ${a.gap_sources}. `;
  if (a.build) law += `BUILD (scoped, never the whole tree): ${a.build}. `;
  if (a.test) law += `TESTS (scoped to what you changed, plus the one regression case you own): ${a.test}. `;
  if (a.backend_commands) law += `PER-BACKEND BUILD/TEST: ${JSON.stringify(a.backend_commands)}. `;
  if (a.verification?.skill) law += `VERIFICATION SKILL: ${a.verification.skill} says how to launch, check, drive and clean up this target. Follow it instead of finding those steps out again, and check a state it lists before you rely on it. `;
  if (forbidden.length > 0) law += `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}. A green that ran one of these is rejected. `;
  law +=
    "Never commit run logs, Tack job ids, host paths, timing tables, speed verdicts or the spur ledger to the repository: evidence kept in the repo follows the project's own rules for where results, runners and benchmarks live (put timings and job ids in your summary instead). ";
  law +=
    "WORK IN LARGE STEPS: what costs time here is waiting and starting over, not computing. Write the whole change before you check the whole of it: code, tests, benchmark, documentation. Then ONE job builds it, runs its tests and the project's linters over everything you changed, goes on past a part that failed, and prints every finding of every part. Mend all of them together, and with each the same kind of mistake in your whole diff, not only in the line that was named; then run that job again. Another build for one more finding of a kind you have already seen is what to avoid. Only a first version may be built and timed before that, once, to see whether the design holds. Submit jobs that do not need each other's results at the same moment. A timing is a job of its own. " +
    "TESTS OF A STEP: run only the tests the change can reach: its own, and those of code that includes or calls what changed. The complete suite runs " + (merge ? "on the target branch after the merges, by Tack," : "once per merge round") + " and in no other step. " +
    (merge ? "THE CHECK BEFORE A MERGE, whatever command or script the project's rules name for it, is run by Tack itself on this machine: no step has to, whoever those rules ask to, and none is blocked because it cannot; to repair what it found, run the part of it that failed. " : "");
  law +=
    "GIT: an item is one branch in one worktree for its whole life. Never add a second worktree or a clone for a step; a scratch copy for a negative control or a baseline is the one exception, removed when the step ends. Bring the target branch in with git merge " + (merge ? "only when the step asks for it (Tack merges finished branches and says when one conflicts), or when the item needs something" : "at the start of an attempt, or when the item needs something") + " that is there and not in your branch (a file, a table every feature is entered in, a rule that is newer than your branch): that is no reason to stop, so merge and go on. Never rebase, reset, stash, or switch the worktree to another branch or commit: that rewrites files, and everything compiles again. Commit before you build what a later step or job will use. Never change git's configuration (git config): every worktree shares it with the person's own checkout. Commit only under the name git is configured with, never under another one (git -c user.name, --author, GIT_AUTHOR_NAME); where git knows none, stop, leave the work uncommitted and return blocked: only the person sets it. ";
  law += "ORACLE NUMBERS come from running the oracle offline (a pin script checked into the repo), never from this code's own output. ";
  law +=
    "The oracle fixes the observable and the tolerance, not the method. Start from its algorithm and cite its files and functions; design your own (a different, faster or new algorithm) whenever that beats it or the oracle has none. Document an algorithm of your own where the item's evidence lives: equations, cost, and why it computes the oracle's observable. ";
  law += "Before a step that changed files reports green, run the project's own formatter and linter on them exactly as its merge gate does, and commit the result (never pass --no-verify to git commit or git push): a branch that fails there comes back from the merge queue. ";
  law +=
    "When a step cannot finish because another item must be merged first, or because of a decision that is not this step's to take, finish and commit all the rest, and return blocked with the reason in summary and waits_for naming it: the item is set aside without using up an attempt. No person is there to be asked: such a decision is taken by an agent that had no part in the item, so put in summary what there is to choose between and what speaks for each. ";
  law +=
    "YOUR AREA HAS A LEAD, who gave out this item and answers what you ask. When you do not know how to go on (the item leaves something open, the plan does not fit the code, two ways are equally good and later work depends on which), do not guess and do not search for an hour: commit what you have and answer status=blocked with question filled in. You get the answer and go on where you were. What you can find out in a few minutes is no question. ";
  law +=
    "DOCUMENTATION is part of the change, not a later step: a branch that adds or changes behaviour a user sees also updates what users read about it (guide pages, API docs and docstrings, examples, help text), where and in the language the project keeps them: what it does, how to call it, its limits and the backends it runs on, with an example that runs as written. A branch that changes nothing a user sees leaves the docs alone. ";
  law += "Every backend computes the same observable as the CPU path, within the stated tolerance; the CPU path is the in-repo reference for the others. ";
  law += `A GPU backend may use its own algorithm designed for the device (different decomposition, batching, fused kernels, data layout, a different but equivalent formulation) whenever that makes it faster; it must still reproduce the CPU path's results within the tolerance, and the CPU path decides what is right. Document such an algorithm next to the item's evidence.${gpuMinSpeedup > 0 ? ` Every GPU backend must run at least ${gpuMinSpeedup}x faster than the CPU path.` : " Time every GPU backend against the CPU path and report it; no speed is required."} `;
  law += "THE HARNESS IS NOT YOURS: never add, change or delete AGENTS.md, CLAUDE.md, or anything under .agents, .claude, .codex or .cursor, and never write a skill, unless the item itself asks for that. When one of them is wrong, say so in your summary. ";
  law +=
    "PUBLISHING IS NOT PART OF AN ITEM: pull requests, the commits, tags or versions that repositories name of one another, approvals, releases and CI that runs elsewhere are for whoever publishes the branch later, also where the repository's own rules speak of them. " +
    "They are never a reason to block, to call a head red, to hold a merge up, or a problem to report. What publishing will need, say once in your summary. ";
  law += "Never push unless told to in this step, never force, never reset the target branch, never delete a branch that is not fully merged. ";
  law +=
`DISK: every build directory, environment (venv, node_modules) and scratch file of an item goes in ${workRoot}/<slug>/ and nowhere else, or in ${jobRoot}/tmp/<slug>/ when another machine must see it; never in the repository, beside it or in a home directory. Tack deletes both, the worktree and everything uncommitted in it the moment the item ends: what must stay is committed or is evidence. Keep them small: one build directory per configuration, named after the configuration and never after a step, commit or attempt. Every step of the item, verification too, builds on in it, and none cleans or removes it: a new directory compiles everything again; no debug info and no incremental state unless you are debugging (CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0; CMake: no -g). ` +
    "FEW FILES: write what many cases or runs produce into ONE file, a line per case (JSON Lines, or an SQLite database when it is searched), never a file per case, per run or per poll. Evidence is what a reader needs to check a claim: the numbers in one JSON Lines file, the command, and the end of a failed log; no copies of sources, builds or inputs. The evidence of an item that ended days ago is one archive, <slug>.tar.gz: read a file of it with tar -xOf. Never delete sources, tests, specs, pins or .git. ";
  if (remoteOn && !localOn) {
    law +=
      "NO LOCAL COMPUTE: never configure, build, test, run the oracle, benchmark or probe hardware on this host, for any backend, CPU included. Every such step is a molq job per REMOTE COMPUTE; on this host you only edit, use git, submit, wait and read results. ";
  }
  if (remoteOn) {
    law +=
      `REMOTE COMPUTE: ${molq.command} only submits jobs and fetches logs; Spur decides the Pareto-optimal resource allocation per task. When a step specifies SPUR RESOURCE BRAIN, use that exact cluster, cpus, memory_gib, gpus and time_limit_seconds. The template below shows only the form: its <…> are for the numbers of SPUR RESOURCE BRAIN, and a job it does not speak of takes as many cores as its program uses. ` +
      `${localOn ? "a backend marked remote has no device on this host; run its" : "every backend is remote; run each"} build, tests, accuracy check and timings as molq jobs on ${spread ? "one of the clusters" : "the cluster"} ${clusters.join(", ") || "(molq has no default_cluster and the run names none: report blocked)"}. Submit with molq and in no other way: no wrapper, no script file, no job directory of your own. The script goes inside the spec: ` +
      `${molq.command} job submit ${spread ? "<cluster>" : compute.cluster} --project-root ${jobRoot} --request-key spur-<slug>-<backend>-<step> --spec @- <<'EOF'\n${JSON.stringify(
        sized(buildSpec(
          {
            argv: ["bash", "-c", "<script>"],
            cwd: "<worktree>",
            ...(compute.gpus > 0 && { gpus: compute.gpus }),
            cpus: compute.cpus,
            memory_gib: compute.memoryGib,
            time_limit_seconds: compute.timeLimit,
            name: "spur-<slug>-<backend>-<step>",
          },
        )),
      )}\nEOF\n(<repo> is the main checkout, never a worktree; build the JSON with jq, --arg script "$script", so the script is quoted right). ` +
      `LOOK BEFORE YOU SUBMIT: run bash -n on the script, and let its first lines check what it needs (command -v for each program that is not in a plain system, test -e for each file) and end at once naming what is missing: a job that waited an hour for its place and then finds no such command is lost. ` +
      `Leave accelerators out of a job that needs no device (builds, unit tests, CPU checks): it need not wait for one. The job starts in <worktree>, on the same storage and paths as this host: copy nothing. Build outside the sources, in ${workRoot}/<slug>/ on the machine's own disk. It usually stays from one job of the item to the next, so build incrementally; the machine may also have been replaced in between, so configure again whenever it is missing. That directory does not exist on this host: read it and run its binaries with further jobs. The machine has none of your shell's variables, and other jobs run on it too: use as many threads as the CPUs you asked for. Print results as JSON lines to stdout. ` +
      (spread
        ? slots
          ? `<cluster> is the one with the fewest jobs at that moment: for c in ${clusters.join(" ")}; do echo "$c $(for s in queued running; do ${molq.command} job list $c --state $s; done | jq -s 'map(.result.snapshots | length) | add')"; done. The item's builds are on ${slots.cluster}, so each job may go to another one. `
          : `<cluster> is the one SPUR RESOURCE BRAIN names (falling back to PROJECT LAW, or: c=(${clusters.join(" ")}); echo "\${c[$(printf %s '<slug>' | cksum | cut -d' ' -f1) % ${clusters.length}]}"). Every step of the item uses that one and no other: each is a machine of its own with its own queue, and the item's build directory is there. `
        : "") +
      `Keep .result.ref of the answer (one line of JSON). ${following} Then read ${output}. Always inspect status timestamps, exit_code, failure_reason, memory/CPU logs, and GPU watchdog streams (--stream gpu, --stream watchdog when GPU used), and report them in resource_logs so Spur converges each task to its Pareto optimum. molq keeps it 3 days: copy what is evidence. The request key makes a resubmission after a crash find the same job. A job in state queued waits for its turn, on the cluster or under molq's budgets: wait for it, never submit it a second time or elsewhere. Never put a credential in a job. Quote the run_id and state in your summary. ` +
      "This recipe replaces any machine, node, cluster, module setup or job script the project's own docs prescribe for a backend (a named GPU node, a site job template): those describe other environments. A backend bootstrap marked remote runs on the device its smoke job saw; target that device's architecture; never report a backend blocked because the docs name different hardware. ";
  }
  if (localOn && slots)
    law +=
      `HEAVY COMMANDS: many agents share this host, so every configure, build, test suite, oracle run and benchmark is a molq job on ANOTHER MACHINE, ${slots.cluster}, which queues them; submit with molq and in no other way (sizing cpus/memory/time per SPUR RESOURCE BRAIN when given, and reading job status/logs into resource_logs): ` +
      `${molq.command} job submit ${slots.cluster} --project-root ${jobRoot} --name <slug>-<step> --cpus-per-task ${slots.cpus ?? 16} --memory-bytes ${(slots.memory_gib ?? 32) * 1024 ** 3} --time-limit-seconds ${slots.time_limit_seconds ?? 7200} -- bash -c 'cd <worktree> && <commands>'. ` +
      `Keep .result.ref of the answer (one line of JSON). ${following} Read ${output}. ` +
      `It has the same ${slots.shared_root ?? "repository"} storage and toolchains, but none of your shell's variables (set PATH and whatever else the command needs in it) and its own /tmp: a build directory under /tmp exists only there, so read it, run its binaries and remove it with further jobs. ${slots.whole_machine ? "Every command may use the WHOLE machine: nproc shows all its cores, --cpus-per-task only counts how many commands it takes at once. Others use it too, so time a benchmark against its counterpart in alternation (A B A B), never one after the other hours apart." : `Ask for the CPUs the command uses (never more than ${slots.max_cpus ?? 64}): they are yours alone and nproc says how many. Time a benchmark with as many as it has threads.`} No device there. `;
  if (localOn)
    law +=
      "USE THE CORES: an idle core is lost time. Build with --parallel $(nproc), run test suites with all their workers, and run every step that does not need another's result AT THE SAME TIME (lint, unit tests, binding tests, docs, builds of different targets, each with a build directory and environment of its own), never one after another in a loop. When a command runs long at one core, look what it waits for: a lock, a serial compiler setting, one worker. Report it, with the cause, as a finding. ";
  law += `PARALLEL WORK: other agents are changing this repository in their own worktrees right now, sometimes the same files, and every branch is merged with git. Change only the lines your item needs, put new code in files of its own where the layout allows, and never reorder, reformat or tidy code you did not have to change. COMMON FUNCTIONS: when you add a parameter to a function that others call (test and benchmark helpers too), give it a default, so that the calls in branches that are not merged yet still build and mean what they did.${sharedFiles.length ? ` SHARED FILES (${sharedFiles.join(", ")}): only add the lines your item needs, next to related ones; never reorder, reformat or rewrite them, because others add to them too.` : ""} `;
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
    reportEvery: a.report_every ?? REPORT_EVERY,
    ...(a.chief_change !== undefined && {
      chiefChange: chiefTarget(a.chief_change), effort: a.effort,
      // Keep the caller's constraints separate from the generated instructions:
      // the proposal itself can change the latter.
      workload: {
        law: a.law, benchmarkRule, gaps: a.gap_sources, build: a.build, test: a.test, commands: a.backend_commands,
        verification: a.verification?.skill, slots, gpuBudget: c.gpu_budget,
      },
    }),
    chiefEvery: Math.max(a.chief_every ?? CHIEF_EVERY, 0),
    ahead,
    mergeBatch,
    merge: deliver === "merge" ? merge : undefined,
    cpuFirst: a.cpu_first === true,
    tooling: a.tooling !== false,
    newItems: a.new_items !== false,
    splitAfter,
    maxWaves,
    verified,
    sharedFiles,
    areas,
    fields,
    maxAgents,
    oracleSpeedup,
    maxItemAttempts,
    requirePerf,
    minSpeedup,
    gpuMinSpeedup,
    optimizeRounds,
    speedBeside: a.speed_beside ?? true,
    maxOptimizeRounds,
    minRoundGain,
    stallWaves,
    maxFailWaves,
    requestedBackends,
    allowBuildOnly,
    deliver,
    ledger,
    forbidden,
    branchPrefix,
    remoteOn,
    localOn,
    compute,
    intermediates,
    evidenceRoot,
    jobRoot,
    workRoot,
    /** Where jobs of this run may still be at work when their item ends. */
    clusters: [...(remoteOn ? clusters : []), ...(localOn && slots ? [slots.cluster] : [])].filter(Boolean),
    molq,
    verifiers,
    reviewOn,
    maxRepairRounds,
    said,
    auditSample,
    feedback,
    law,
    namedBackends,
  };
}
