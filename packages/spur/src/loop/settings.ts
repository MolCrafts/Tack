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

export interface Args {
  target?: string;
  goal?: string;
  oracle?: string;
  /** "capability" or "perf": only gaps of that kind. */
  mode?: string;
  target_branch?: string;
  /** Minutes between two reports the run writes to its log (15); 0 for none. */
  report_every?: number;
  /** Minutes between two reports of the chief of staff to the person who started the run (120); 0: only at the end. */
  chief_every?: number;
  chief_change?: ChiefTarget;
  /** How many agents work at the same time (16): the one number that sets the scale. */
  agents?: number;
  /** Items kept waiting beyond those at work; below that the next census starts. */
  research_ahead?: number;
  /** Branches one merge round takes together: one build and one test run for all of them. */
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
  /** When this many items that nobody has begun name one file, it is divided by capability first and they wait for that (3). */
  split_before?: number;
  /** Census rounds (3); null for no limit: until no gap is left or no new item is found. After the last one nothing is retried. */
  max_waves?: number | null;
  /** Branches an earlier run verified and did not merge. */
  verified?: Verified[];
  /** Files many items must add a line to (build lists, registries): exempt from the one-writer rule, additions only. */
  shared_files?: string[];
  /** The parts of the target that must all move forward: work is spread evenly over them. */
  areas?: (string | { id: string; name?: string })[];
  /** Agent calls the whole run may make; no limit unless given. */
  max_agents?: number | null;
  /** How much faster than the oracle each backend must run (1.2): one number, or one per backend with "default" for the others. */
  min_oracle_speedup?: number | Record<string, number>;
  max_item_attempts?: number;
  /** Default: where the run names an oracle or a speed. */
  require_perf?: boolean;
  /** What perf work must gain over the target branch (1.05). */
  min_speedup?: number;
  /** What a GPU must gain over the CPU path (2 with the speed gate, else its time is only recorded). */
  gpu_min_speedup?: number;
  stall_waves?: number;
  max_fail_waves?: number;
  /** Backends named here are part of the goal; unsaid, those this machine can use. */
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
    /** Compute goes through molq, CPU work included; false: this host builds and runs. */
    enabled?: boolean;
    /** GPUs in use at once, as the person who started the run said (../gpus.ts). */
    gpu_budget?: number;
    /** A backend with a device on this host builds and runs here. */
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
  /** How often the code of an item is repaired and checked again before it is skipped (2). */
  max_repair_rounds?: number;
  audit_sample?: number;
  /** Issues, PR reviews and documents the census reads besides the oracle. */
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

const lines = (...parts: unknown[]): string => parts.filter(Boolean).join("\n");
const within = (value: number, low: number, high = Infinity): number => Math.min(Math.max(value, low), high);

export function readSettings(a: Args = {}, molq: MolqClient, checkout: Pick<Checkout, "name" | "key">) {
  const { merge, verified = [], shared_files: sharedFiles = [], forbidden_commands: forbidden = [], backends: namedBackends = [], min_oracle_speedup: speedup, build_slots: slots, compute: c = {} } = a;
  const positive = (name: "agents" | "research_ahead" | "merge_batch", unsaid: number): number => {
    const value = a[name] ?? unsaid;
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`spur: ${name} must be a positive whole number, got ${JSON.stringify(value)}`);
    return value;
  };
  for (const [name, value] of Object.entries({ shared_files: sharedFiles, forbidden_commands: forbidden, backends: namedBackends, areas: a.areas ?? [], verified }))
    if (!Array.isArray(value)) throw new Error(`spur: ${name} must be a list, got ${JSON.stringify(value)}`);
  if (merge !== undefined && !(merge.check && Array.isArray(merge.suites) && merge.suites.length > 0 && merge.suites.every(Boolean))) throw new Error("spur: merge needs a check command and at least one command in suites");
  const areas = (a.areas ?? []).map((area) => (typeof area === "string" ? { id: area, name: area } : { id: area.id, name: area.name ?? area.id }));
  if (areas.some(({ id }) => !/^[\w.-]+$/.test(id)) || new Set(areas.map(({ id }) => id)).size !== areas.length) throw new Error("spur: areas need distinct ids of letters, digits, dots or dashes");
  for (const one of verified) if (!one.slug || !/^[0-9a-f]{7,64}$/.test(one.commit)) throw new Error(`spur: verified needs a slug and the verified commit, got ${JSON.stringify(one)}`);

  const agents = positive("agents", AGENTS);
  const target = a.target ?? "this repository";
  const targetSlug = target.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const referenced = a.oracle !== undefined;
  const oracle = a.oracle ?? "the reference implementation named in the project's docs";
  const goal = a.goal ?? (referenced ? "close the largest capability, backend or performance gap against the oracle" : "bring the project forward where that is worth most");
  const requirePerf = a.require_perf ?? (referenced || speedup !== undefined);
  const deliver = a.deliver === "pr" ? "pr" : "merge";

  const remoteOn = c.enabled !== false;
  const localOn = !remoteOn || c.local === true;
  const machines = c.clusters?.length ? [...new Set(c.clusters)] : [c.cluster ?? molq.cluster ?? ""].filter(Boolean);
  const compute = { cluster: machines[0] ?? "", gpus: c.gpus ?? 1, cpus: c.cpus ?? 16, memoryGib: c.memory_gib ?? 64, timeLimit: c.time_limit_seconds ?? 7200 };
  const workName = (a.target ? targetSlug : checkout.name.replace(/[^\w.-]+/g, "-")).replace(/^[^a-zA-Z0-9]+/, "").slice(0, 60).replace(/[-.]+$/, "") || "run";
  const workRoot = `${WORK_ROOT}/${workName}-${checkout.key}`;

  const law = lines(
    `TARGET: ${target}. GOAL: ${goal}.${referenced ? ` ORACLE: ${oracle}.` : ""} The repository's AGENTS.md and CLAUDE.md come first.`,
    a.law && `PROJECT LAW: ${a.law}`,
    a.build && `BUILD: ${a.build}`,
    a.test && `TESTS: ${a.test}`,
    a.backend_commands && `BY BACKEND: ${JSON.stringify(a.backend_commands)}`,
    a.verification?.skill && `VERIFICATION SKILL: ${a.verification.skill} says how to launch, check, drive and clean up this target.`,
    a.benchmark_rule && `BENCHMARK, where a speed is measured: ${a.benchmark_rule}`,
    forbidden.length > 0 && `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}`,
    !localOn && "NO LOCAL COMPUTE: on this host only edit, use git, submit jobs and read results. Never build, test, time or probe here, for any backend.",
  );
  const writing = lines(
    "SCOPE: only what the item asks; tidy nothing else.",
    `REUSE: before you write a function, look for it in the file, the package, the workspace, the dependencies and the standard library, and call what fits directly. For a hard case: ${join(JUDICIOUS_ROOT, "skills")}/{reuse,critique,distill,perf}/SKILL.md.`,
    "GIT: merge the target branch in when you need it; never rebase, reset, stash, push, skip hooks, delete a branch or change git's configuration. Where git has no name to commit under, return blocked.",
    `OTHERS change this repository at the same time: a new parameter of a shared function gets a default.${sharedFiles.length ? ` In ${sharedFiles.join(", ")} only add your lines, next to related ones.` : ""}`,
    referenced && "REFERENCE NUMBERS come from the oracle or published data, never from this code. The oracle fixes the result and the tolerance, not the method.",
    "NOT YOURS, unless the item asks for it: pull requests, tags, versions, releases, and the agents' files (AGENTS.md, CLAUDE.md, .agents, .claude, .codex, .cursor).",
  );

  // Everything a job leaves is in the project's .tack/, which git ignores and Tack cleans up.
  const jobRoot = "<repo>/.tack";
  const after =
    `Keep .result.ref. Wait: ${molq.command} job wait --ref '<ref>' --timeout <seconds> (exit 0: succeeded; when it only ran out of time, wait again). State and exit code: ${molq.command} job status --ref '<ref>'. Stop it when you give up: ${molq.command} job cancel --ref '<ref>'. ` +
    `Read its output with ${molq.command} job logs --ref '<ref>' [--stream stdout|stderr|gpu|watchdog] (.result.text).`;
  const remoteJobs = (): string => {
    const name = "spur-<slug>-<backend>-<step>";
    const spec = buildSpec({ argv: ["bash", "-c", "<script>"], cwd: "<worktree>", gpus: compute.gpus, time_limit_seconds: compute.timeLimit, name });
    // Cores and memory are the coordinator's to say.
    const sized = { ...spec, resources: { ...(spec.resources as object), cpus_per_task: "<cpus>", memory_bytes: "<memory_gib * 1024^3>" } };
    const which = slots
      ? `<cluster> is the one with the fewest jobs at that moment: for c in ${machines.join(" ")}; do echo "$c $(for s in queued running; do ${molq.command} job list $c --state $s; done | jq -s 'map(.result.snapshots | length) | add')"; done. The item's builds are on ${slots.cluster}. `
      : `<cluster> is the one SPUR RESOURCE BRAIN names, for every step of the item: its build is there (else: c=(${machines.join(" ")}); echo "\${c[$(printf %s '<slug>' | cksum | cut -d' ' -f1) % ${machines.length}]}"). `;
    return (
      `REMOTE COMPUTE: ${localOn ? "a backend marked remote has no device here; its" : "every"} build, test and timing is a molq job on ${machines.join(" or ")}, submitted like this and in no other way:\n` +
      `${molq.command} job submit ${machines.length > 1 ? "<cluster>" : compute.cluster} --project-root ${jobRoot} --request-key ${name} --spec @- <<'EOF'\n${JSON.stringify(sized)}\nEOF\n` +
      `The numbers are those of SPUR RESOURCE BRAIN in your step. <repo> is the main checkout. Build the JSON with jq --arg script "$script", check the script with bash -n, and let its first lines check what it needs. No accelerators where no device is needed. ` +
      "The job starts in the worktree, on the storage of this host, without your shell's variables; its /tmp is its own machine's. " +
      `${machines.length > 1 ? which : ""}${after} A queued job waits for its turn: do not submit it again. This goes before any machine or job script the project's docs name.`
    );
  };
  const running = lines(
    "BUILD AND TEST ONLY WHAT CHANGES: its module's target and tests; the project's instructions or build files name them. Never all of it. Keep the build's options: others recompile all.",
    `FILES: builds outside the worktree, environments and scratch go in ${workRoot}/<slug>/, where the next step finds them${remoteOn ? `; what another machine must see, in ${jobRoot}/tmp/<slug>/` : ""}. Commit no logs, timings, host paths or job ids.`,
    "STUCK: what another item has to bring goes in waits_for; what you cannot settle in a few minutes goes in question, and your lead answers. Commit first. What you could not run is not green.",
    remoteOn && compute.cluster && remoteJobs(),
    localOn && slots &&
      `HEAVY COMMANDS (configure, build, test suite, oracle, benchmark) are molq jobs on ${slots.cluster}, submitted like this and in no other way: ` +
      `${molq.command} job submit ${slots.cluster} --project-root ${jobRoot} --name <slug>-<step> --cpus-per-task ${slots.cpus ?? 16} --memory-bytes ${(slots.memory_gib ?? 32) * 1024 ** 3} --time-limit-seconds ${slots.time_limit_seconds ?? 7200} -- bash -c 'cd <worktree> && <commands>'. ${after} ` +
      `It has this ${slots.shared_root ?? "repository"} storage and its toolchains, none of your shell's variables, no device, and a /tmp of its own. ${slots.whole_machine ? "A command may use the WHOLE machine; others do too, so time by turns (A B A B)." : `Ask for the CPUs the command uses, at most ${slots.max_cpus ?? 64}: they are yours alone.`}`,
    localOn && "Use the cores there are: build and test in parallel.",
  );

  return {
    target,
    goal,
    oracle,
    /** The run names a reference implementation: results and speed are held to it. */
    referenced,
    mode: a.mode,
    targetBranch: a.target_branch ?? "",
    agents,
    reportEvery: a.report_every ?? 15,
    ...(a.chief_change !== undefined && {
      chiefChange: chiefTarget(a.chief_change), effort: a.effort,
      // The person's constraints apart from the generated instructions, which the proposal itself can change.
      workload: {
        law: a.law, benchmarkRule: a.benchmark_rule, gaps: a.gap_sources, build: a.build, test: a.test, commands: a.backend_commands,
        verification: a.verification?.skill, slots, gpuBudget: c.gpu_budget,
      },
    }),
    chiefEvery: within(a.chief_every ?? 120, 0),
    ahead: positive("research_ahead", Math.ceil(agents / 2)),
    mergeBatch: positive("merge_batch", Math.max(8, Math.ceil(agents / 6))),
    merge: deliver === "merge" ? merge : undefined,
    cpuFirst: a.cpu_first === true,
    tooling: a.tooling !== false,
    newItems: a.new_items !== false,
    splitAfter: within(a.split_after ?? 6, 2),
    splitBefore: within(a.split_before ?? 3, 2),
    maxWaves: a.max_waves === null ? Infinity : within(a.max_waves ?? 3, 1, 200),
    verified,
    sharedFiles,
    areas,
    /** The person named them: a shared backlog gives this run only the cards of these. `areas` itself may grow in any run. */
    byArea: areas.length > 0,
    /** What has a lead and a brief of its own: each area, or the target as a whole. */
    fields: areas.length > 0 ? areas : [{ id: targetSlug.replace(/^-+/, "") || "target", name: target }],
    maxAgents: a.max_agents == null ? Infinity : within(a.max_agents, 16),
    oracleSpeedup: (backend: string): number => (typeof speedup === "number" ? speedup : (speedup?.[backend] ?? speedup?.default ?? 1.2)),
    maxItemAttempts: within(a.max_item_attempts ?? 3, 1, 10),
    requirePerf,
    minSpeedup: a.min_speedup ?? 1.05,
    gpuMinSpeedup: a.gpu_min_speedup ?? (requirePerf ? 2 : 0),
    stallWaves: a.stall_waves ?? 2,
    maxFailWaves: a.max_fail_waves ?? 3,
    namedBackends,
    requestedBackends: namedBackends.length > 0 ? namedBackends : ["cpu", "cuda", "hip", "metal", "sycl"],
    allowBuildOnly: a.allow_build_only ?? true,
    deliver,
    ledger: a.ledger ?? `${jobRoot}/spur/ledgers/${targetSlug}.md`,
    forbidden,
    branchPrefix: a.branch_prefix ?? "spur/",
    remoteOn,
    localOn,
    compute,
    intermediates: a.intermediates?.length ? a.intermediates : ["perf.data*", "*.nsys-rep", "*.ncu-rep", "*.qdrep", "gmon.out", "callgrind.out.*", "massif.out.*", "*.prof"],
    /** Evidence outlives worktrees and run directories: it is beside the ledger. */
    evidenceRoot: a.evidence_root ?? `${jobRoot}/spur/evidence/${targetSlug}`,
    /** Every build directory and scratch file of an item is in <workRoot>/<slug>/ (./finish.ts): of this checkout, and the same one when the run is carried on. */
    workRoot,
    /** The worktree of an item is <worktrees>/<slug>/, from its first step to its merge. */
    worktrees: `${jobRoot}/spur/worktrees/${workName}`,
    /** Where jobs of this run may still be at work when their item ends. */
    clusters: [...(remoteOn ? machines : []), ...(localOn && slots ? [slots.cluster] : [])],
    maxRepairRounds: within(a.max_repair_rounds ?? 2, 0, 5),
    /** What the person said holds; what is left open the chief of staff sets. */
    said: { effort: a.effort?.code !== undefined, rounds: a.max_repair_rounds !== undefined },
    auditSample: within(a.audit_sample ?? 3, 0),
    feedback: a.feedback === undefined ? [] : [a.feedback].flat().map((one) => (typeof one === "string" ? one : JSON.stringify(one))),
    gapSources: a.gap_sources,
    law,
    writing,
    running,
  };
}
