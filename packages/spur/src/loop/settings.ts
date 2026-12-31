/**
 * A spur run's arguments, read once: the numbers that steer the loop, and the
 * rules an agent's prompt starts with: `law` for every one, `writing` for
 * those who write code, `running` for those who run something.
 */
import { buildSpec, type MolqClient } from "@tack/compute";
import { join } from "node:path";
import { JUDICIOUS_ROOT, WORK_ROOT } from "@tack/devkit";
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
  /** Items kept waiting beyond those at work; below that the next census starts. */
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
  const goal = a.goal ?? (a.oracle === undefined ? "bring the project forward where that is worth most" : "close the largest capability, backend or performance gap against the oracle");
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
  const ahead = count("research_ahead") ?? Math.ceil(agents / 2);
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
  const maxItemAttempts = Math.min(Math.max(a.max_item_attempts ?? 3, 1), 10);
  // There is a speed to hold only where the run names what to compare with, or asks for it.
  const requirePerf = a.require_perf ?? (a.oracle !== undefined || a.min_oracle_speedup !== undefined);
  const minSpeedup = a.min_speedup ?? 1.05;
  // Without the speed gate a GPU timing is recorded, not judged, unless the caller names a floor.
  const gpuMinSpeedup = a.gpu_min_speedup ?? (requirePerf ? 2.0 : 0);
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

  // What every agent of the run is told, and nothing that only some of them need.
  const law = [
    `TARGET: ${target}. GOAL: ${goal}.${a.oracle === undefined ? "" : ` ORACLE: ${oracle}.`} The repository's AGENTS.md and CLAUDE.md come first.`,
    a.law && `PROJECT LAW: ${a.law}`,
    a.build && `BUILD: ${a.build}`,
    a.test && `TESTS: ${a.test}`,
    a.backend_commands && `BY BACKEND: ${JSON.stringify(a.backend_commands)}`,
    a.verification?.skill && `VERIFICATION SKILL: ${a.verification.skill} says how to launch, check, drive and clean up this target.`,
    a.benchmark_rule && `BENCHMARK, where a speed is measured: ${a.benchmark_rule}`,
    forbidden.length > 0 && `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}`,
    remoteOn && !localOn && "NO LOCAL COMPUTE: on this host only edit, use git, submit jobs and read results. Never build, test, time or probe here, for any backend.",
  ].filter(Boolean).join("\n");

  // What those who write code are told besides.
  const writing = [
    "SCOPE: only what the item asks; tidy nothing else. Run the tests the change can reach; Tack runs the complete suite after the merge.",
    `REUSE: before you write a function, look for it in the file, the package, the workspace, the dependencies and the standard library, and call what fits directly. For a hard case: ${join(JUDICIOUS_ROOT, "skills")}/{reuse,critique,distill,perf}/SKILL.md.`,
    "GIT: one branch and one worktree for the item. Merge the target branch in when you need it; never rebase, reset, stash, push, skip hooks, delete a branch or change git's configuration. Where git has no name to commit under, return blocked.",
    `OTHERS change this repository at the same time: a new parameter of a shared function gets a default.${sharedFiles.length ? ` In ${sharedFiles.join(", ")} only add your lines, next to related ones.` : ""}`,
    a.oracle !== undefined && "REFERENCE NUMBERS come from the oracle or published data, never from this code. The oracle fixes the result and the tolerance, not the method.",
    "NOT YOURS, unless the item asks for it: pull requests, tags, versions, releases, and the agents' files (AGENTS.md, CLAUDE.md, .agents, .claude, .codex, .cursor).",
  ].filter(Boolean).join("\n");

  // What those who run something are told besides.
  const files = `FILES: builds, environments and scratch go in ${workRoot}/<slug>/, where the next step finds them${remoteOn ? `; what another machine must see, in ${jobRoot}/tmp/<slug>/` : ""}. Commit no logs, timings, host paths or job ids.`;
  const stuck = "STUCK: what another item has to bring goes in waits_for; what you cannot settle in a few minutes goes in question, and your lead answers. Commit first. What you could not run is not green.";
  let jobs = "";
  if (remoteOn && compute.cluster !== "")
    jobs +=
      `REMOTE COMPUTE: ${localOn ? "a backend marked remote has no device here; its" : "every"} build, test and timing is a molq job on ${clusters.join(" or ")}, submitted like this and in no other way:\n` +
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
      )}\nEOF\n` +
      `The numbers are those of SPUR RESOURCE BRAIN in your step. <repo> is the main checkout. Build the JSON with jq --arg script "$script", check the script with bash -n, and let its first lines check what it needs. No accelerators where no device is needed. ` +
      "The job starts in the worktree, on the storage of this host, without your shell's variables; its /tmp is its own machine's. " +
      (spread
        ? slots
          ? `<cluster> is the one with the fewest jobs at that moment: for c in ${clusters.join(" ")}; do echo "$c $(for s in queued running; do ${molq.command} job list $c --state $s; done | jq -s 'map(.result.snapshots | length) | add')"; done. The item's builds are on ${slots.cluster}. `
          : `<cluster> is the one SPUR RESOURCE BRAIN names, for every step of the item: its build is there (else: c=(${clusters.join(" ")}); echo "\${c[$(printf %s '<slug>' | cksum | cut -d' ' -f1) % ${clusters.length}]}"). `
        : "") +
      `Keep .result.ref. ${following} Read ${output}. A queued job waits for its turn: do not submit it again. This goes before any machine or job script the project's docs name.\n`;
  if (localOn && slots)
    jobs +=
      `HEAVY COMMANDS (configure, build, test suite, oracle, benchmark) are molq jobs on ${slots.cluster}, submitted like this and in no other way: ` +
      `${molq.command} job submit ${slots.cluster} --project-root ${jobRoot} --name <slug>-<step> --cpus-per-task ${slots.cpus ?? 16} --memory-bytes ${(slots.memory_gib ?? 32) * 1024 ** 3} --time-limit-seconds ${slots.time_limit_seconds ?? 7200} -- bash -c 'cd <worktree> && <commands>'. ` +
      `Keep .result.ref. ${following} Read ${output}. ` +
      `It has this ${slots.shared_root ?? "repository"} storage and its toolchains, none of your shell's variables, no device, and a /tmp of its own. ${slots.whole_machine ? "A command may use the WHOLE machine; others do too, so time by turns (A B A B)." : `Ask for the CPUs the command uses, at most ${slots.max_cpus ?? 64}: they are yours alone.`}\n`;
  if (localOn) jobs += "Use the cores there are: build and test in parallel.\n";
  const running = `${files}\n${stuck}\n${jobs}`.trimEnd();

  /** Backends named in the arguments are part of the goal. */
  const namedBackends = Array.isArray(a.backends) ? a.backends.map(String) : [];
  return {
    target,
    goal,
    oracle,
    /** The run names a reference implementation: results and speed are held to it. */
    referenced: a.oracle !== undefined,
    mode,
    targetBranch,
    agents,
    reportEvery: a.report_every ?? REPORT_EVERY,
    ...(a.chief_change !== undefined && {
      chiefChange: chiefTarget(a.chief_change), effort: a.effort,
      // Keep the caller's constraints separate from the generated instructions:
      // the proposal itself can change the latter.
      workload: {
        law: a.law, benchmarkRule: a.benchmark_rule, gaps: a.gap_sources, build: a.build, test: a.test, commands: a.backend_commands,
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
    workRoot,
    /** Where jobs of this run may still be at work when their item ends. */
    clusters: [...(remoteOn ? clusters : []), ...(localOn && slots ? [slots.cluster] : [])].filter(Boolean),
    molq,
    maxRepairRounds,
    said,
    auditSample,
    feedback,
    gapSources: a.gap_sources,
    law,
    writing,
    running,
    namedBackends,
  };
}
