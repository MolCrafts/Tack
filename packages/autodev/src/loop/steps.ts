/**
 * What happens to one item: Research, then the writing steps in order. Each
 * step is one agent call or a bounded round of them, and hands on what it
 * found; whether that is good enough is ./gates.ts's to say, and what becomes
 * of the item ./loop.ts's.
 */
import type { AgentCall } from "../core/engine.js";
import type { Ask } from "./calls.js";
import { byName, type Gates, green } from "./gates.js";
import { stepKey } from "./journal.js";
import type { Schemas } from "./schemas.js";
import type { Settings } from "./settings.js";
import type { Backend, Confirm, Item, Optimize, Problem, Recheck, Research, Retry, Review, Simplify, Stage, Suggestion, Verify, Work } from "./types.js";

export interface StepsDeps {
  settings: Settings;
  schemas: Schemas;
  gates: Gates;
  /** The rules every prompt starts with, the verification skill included. */
  law: string;
  /** The branch work merges into. */
  branch: string;
  usable: readonly Backend[];
  where(backend: Backend): string;
  /** Backends whose tests can run somewhere. */
  runnable: readonly string[];
  remoteNote: string;
  ask: Ask;
  log(message: string): void;
  /** The run can hardly pay for the items in flight: no further rounds. */
  low(): boolean;
}

/** A fault that was repaired this often and is still there: the repairs share a wrong idea. */
const DOUBTFUL = 2;

export function itemSteps(deps: StepsDeps) {
  const { settings, schemas, gates, law, branch, usable, where, runnable, remoteNote, ask, log, low } = deps;
  const { oracle, gpuMinSpeedup, optimizeRounds, maxOptimizeRounds, branchPrefix, localOn, evidenceRoot, verifiers, reviewOn, maxRepairRounds, oracleSpeedup } = settings;
  const { usedForbidden, evidenceVerdict, verifyFault, againstOracle, blocking, pace, speedVerdict, roundKept } = gates;
  const usableNames = usable.map((b) => b.name);
  const run = <T>({ item, retry, pass }: Pick<Work, "item" | "retry" | "pass">, prompt: string, call: Omit<AgentCall, "prompt">) => ask<T>(prompt, { ...call, item: item.slug }, stepKey(item.slug, retry, call.label), pass);

  const scopeOf = (item: Item): string =>
    (item.closes?.length ? `It closes a group of gaps with one cause (${item.shared_cause || "see the ledger"}): ${item.closes.join(", ")}; fix the cause, and cover every one of them. ` : "") +
    (item.kind === "tooling" ? "This is tooling for the development loop: change no product behaviour, and loosen no test, tolerance, pin, benchmark or gate. " : "");

  /** Repair rounds this item gets: as many as the census gave it, up to the run's own limit. */
  const roundsOf = (item: Item): number => Math.min(Math.max(Math.round(item.rounds ?? 2), 1), maxRepairRounds);

  const PROBLEMS =
    "PROBLEMS are what must be fixed before this branch may merge, and only these four. bug: a wrong result, or a failure a user would meet; its evidence is the exact command you ran and the output it printed. " +
    "gate: a test, tolerance, pin, benchmark or check that was loosened, skipped or removed; its evidence is what was loosened. rule: a rule the project wrote down is broken; its evidence is the rule's own words and its file. " +
    "docs: something users read (a page, docstring, example, help text) says what the software does not do, or this branch adds or changes what users see and nothing they read says so; its evidence is the text and what running it shows. " +
    `Leave out what you could not show: without evidence it does not count. Set pre_existing where ${branch} has the same fault and this branch neither copied it nor made it reachable. An empty list is a good answer. Write a reproduction outside the worktree and change nothing in it. `;
  const asFault = (problem: Problem): Suggestion => ({ title: problem.title, area: "fault", when: "later", where: problem.where, problem: problem.evidence, change: problem.expected, benefit: `${branch} has this fault already` });

  /** One round of repair, by an agent that is told what was found and by whom. */
  const repair = async (s: Work, round: number, phase: string, found: string, titles: readonly string[]): Promise<Stage> => {
    const stubborn = titles.filter((title) => (s.tried?.[title] ?? 0) >= DOUBTFUL);
    const fixed = await run<Stage>(
      s,
      law +
        `REPAIR ${s.item.slug} round ${round} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. ${found} ${scopeOf(s.item)}` +
        (stubborn.length > 0
          ? `ATTACK THE PREMISE: ${stubborn.join("; ")} ${stubborn.length === 1 ? "is" : "are"} still there after ${DOUBTFUL} repairs. Read those commits, write down the one assumption they share, and make the observation that would come out differently if it were false, before you change anything. State both in the summary. `
          : "") +
        `Reproduce it first, find the cause and fix it in the product code; never loosen a test, tolerance, pin or benchmark to pass. Where the software is right and the documentation is wrong, correct the documentation; a repair that changes what a user sees updates it too. Fix only what was found.${remoteNote} Build the touched targets and commit on the branch. status=green only if it built and the fault no longer reproduces; a fresh agent checks it after you.`,
      { label: `repair-${s.item.slug}-${round}`, phase, schema: schemas.stage },
    );
    if (fixed === null) throw new Error("no answer at repair");
    return fixed;
  };
  const counted = (s: Work, titles: readonly string[]): Record<string, number> => ({ ...s.tried, ...Object.fromEntries(titles.map((title) => [title, (s.tried?.[title] ?? 0) + 1])) });
  const asked = (problems: readonly Problem[]): string => `An independent review found what must be fixed before this branch may merge: ${JSON.stringify(problems)}.`;
  /** The problems of an answer that hold the branch up; the target branch's own faults are kept for the ledger. */
  const sift = (s: Work, by: string, problems: readonly Problem[] | undefined): { open: Problem[]; faults: Suggestion[] } => {
    const { open, elsewhere, unproven } = blocking(problems);
    if (open.length > 0) log(`${s.item.slug}: ${by} found ${open.map((problem) => `[${problem.kind}] ${problem.title}`).join("; ")}`);
    if (unproven.length > 0) log(`${s.item.slug}: ${by} gave no evidence for ${unproven.map((problem) => problem.title).join("; ")}: dropped`);
    return { open, faults: [...(s.faults ?? []), ...elsewhere.map(asFault)] };
  };

  /** Read once per item: a later attempt gets the same answer. */
  const research = async ({ item, retry }: { item: Item; retry?: Retry }): Promise<Work> => {
    const required = ["cpu", ...(item.backends ?? usableNames).filter((n) => n !== "cpu" && usableNames.includes(n))];
    const found = await run<Research>(
      { item },
      law +
        `RESEARCH ${item.slug} (${item.kind}): ${item.title}. Acceptance: ${item.acceptance}. Backends to deliver: ${required.join(", ")}. ${scopeOf(item)}` +
        `Understand how ${oracle} does it: open its source (${item.oracle_ref ?? "locate it"}), name the files and functions, and explain the algorithm step by step with its cost. ` +
        "Then say how to make it fast: algorithmic shortcuts the oracle takes, data layout, batching, the library calls it relies on; and for every non-CPU backend the kernel decomposition, memory layout, host-device transfers and libraries to use. " +
        "If the oracle has no corresponding algorithm, or a better one exists, design it yourself: give the derivation, the cost, and how the pin still checks the same observable. " +
        "Write the plan as the steps a worker follows in this repo (CPU path first), and the offline command that produces the oracle pin. In touches list every existing file the plan edits, and in rewrites only those whose existing code it moves, renames or restructures: other items may edit a file in touches at the same time and git merges them, but a file in rewrites is kept from everyone else until this item is merged. Prefer a plan that adds beside the existing code, with new code in files of its own. Edit nothing. status=blocked only if the observable itself cannot be pinned against the oracle.",
      { label: `research-${item.slug}`, phase: "Research", schema: schemas.research, readOnly: true },
    );
    return { item, ...(retry !== undefined && { retry }), required, research: found };
  };

  /** Independent verifiers, one after another in the same worktree; the first fault ends the round. */
  const verified = async (s: Work, suffix: string): Promise<{ verify: Verify | null; fault?: string }> => {
    const label = `verify-${s.item.slug}`;
    const verifyOnce = (suffix: string) =>
      run<Verify>(
        s,
        law +
          `VERIFY ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. You did not write this code: judge what it does, not what its author says. Backends: ${s.required.join(", ")} (devices: ${runnable.join(", ") || "cpu only"}). ${scopeOf(s.item)}` +
          "1) Run the unit tests the change can reach (TESTS OF A STEP), and the one regression case it owns, on every backend that has a device. " +
          (s.item.kind === "tooling"
            ? `2) Check the acceptance (${s.item.acceptance}): the tool or check catches the finding it is for and passes on the clean tree; report that as accuracy_ok on cpu. 3) Do not time it. `
            : `2) Accuracy: CPU against the offline ${oracle} pin; every other backend that ran against the CPU path and the pin; within the tolerance already used for that observable (${s.item.acceptance}); report max_error per backend and the tolerance. ` +
              `3) Speed: on ${s.item.benchmark ?? "the item's benchmark"}, time every backend that ran and ${oracle} with the same threads and input (best of 3, warm); report t_s per backend and t_oracle_s${s.item.kind === "perf" ? `, and t_before_s per backend on ${branch} built the same way` : ""}. Where ${oracle} cannot run this calculation at all, say so in no_oracle_time and time the backends all the same. perf_exempt only when timing cannot mean anything on any backend (say why). `) +
          `4) Drive it as a user would, on every backend that runs, through the public entry point (${s.item.entry_point || "find it: the public API, command or input file"}), not an internal setter, a test hook or the unit test. For each backend save the command, its output and the resulting state under ${evidenceRoot}/${s.item.slug}/ (copy a remote job's results there) and report it in evidence with the path, checked to exist. If no public entry point reaches it, report no evidence and say so. Run the examples of the documentation this branch added or changed exactly as written: one that does not do what the text says makes the head red. ` +
          "5) Negative control: in a scratch copy, never in this worktree, break the change on purpose and show the check fails (negative_control). " +
          "6) Compare the diff with the target branch: name in gates_weakened any existing assertion, tolerance, pin, benchmark or map requirement it loosened that neither the acceptance nor PROJECT LAW asks for (one they ask for goes in the summary, with the words that ask for it), and in irreversible any effect a git revert would not undo. " +
          remoteNote +
          " A backend that ran nowhere: built=true, ran=false. Fix nothing in this step. status describes the head of this branch: a commit named in the acceptance or the ledger that later commits replaced is only a baseline, and its failures never make the head red. status=green only if every test that ran passed and accuracy held; slow timings never make it red (Optimize comes next). Put every command in test_commands and the commit in head_sha. Keep the item's build directories for the next step.",
        { label: `${label}${suffix}`, phase: "Verify", schema: schemas.verify },
      );
    const seen: Verify[] = [];
    for (let n = 1; n <= verifiers; n += 1) {
      const v = await verifyOnce(`${suffix}${n > 1 ? `-v${n}` : ""}`);
      const fault = verifyFault(s.required, v);
      if (fault !== undefined) return { verify: v, fault };
      seen.push(v!);
    }
    // Every verifier needs its own evidence: the weakest one decides.
    return { verify: seen.find((one) => !evidenceVerdict(s.required, one, one.evidence).ok) ?? seen[0]! };
  };

  /** A second pair of eyes: what must be fixed holds the merge up, what could be better goes to Optimize, Simplify and the ledger. */
  const reviewed = async (s: Work, suffix: string, earlier: readonly Problem[]): Promise<Review> => {
    const timed = (s.verify!.backends ?? []).filter((r) => r.t_s).map((r) => `${r.backend} ${r.t_s} s`);
    const r = await run<Review>(
      s,
      law +
        `REVIEW ${s.item.slug} (${s.item.kind}): ${s.item.title}. Worktree ${s.impl!.worktree_path}; read the diff of ${s.impl!.branch} against ${branch} and the code around it; cd there for every command. You wrote none of this and start without its author's plan or reasons: form your own view of how it should be built first, then compare. Its behaviour is already verified; do not repeat its tests and do not look for style. ${scopeOf(s.item)}` +
        PROBLEMS +
        "Read the documentation as part of the diff: does it say what the software does now, is every new or changed behaviour in it, do its examples run as written? Look for what the verification did not try: other inputs, limits, combinations, error paths. " +
        (earlier.length > 0 ? `These problems were found before and are said to be fixed: ${JSON.stringify(earlier)}. ` : "") +
        "SUGGESTIONS are everything else that would make it better; they hold nothing up. " +
        "ARCHITECTURE: is the code in the right layer, does it reuse what the repository has, is one rule written twice (across backends, bindings, styles), is an interface wider or a file more tangled than needed, will the next feature of this family fit without a copy? " +
        `PERFORMANCE: algorithm and complexity, data layout, allocation, vectorisation and threading, host-device transfers; where it matters, profile the benchmark (${s.item.benchmark ?? "the item's benchmark"}) instead of guessing${timed.length ? ` (verified timings: ${timed.join(", ")}${s.verify!.t_oracle_s ? `, ${oracle} ${s.verify!.t_oracle_s} s` : ""})` : ""}. ` +
        "Suggest only what a maintainer would accept: at most 6, the most valuable first, each with the place, the problem, the concrete change and what it gains. None is a good answer when the code is right. Never suggest a wider tolerance, a dropped check or a public API removal. Edit nothing in the repository." +
        remoteNote,
      { label: `review-${s.item.slug}${suffix}`, phase: "Review", schema: schemas.review },
    );
    if (r === null) throw new Error("no answer at review");
    const now = r.suggestions.filter((x) => x.when === "now").length;
    log(`review of ${s.item.slug}: ${now} for this branch, ${r.suggestions.length - now} for later${r.suggestions.length ? `: ${r.suggestions.map((x) => `[${x.area}] ${x.title}`).join("; ")}` : ""}. ${r.summary}`);
    return r;
  };

  /** A small repair needs a small check: what it was for, and what it changed. */
  const rechecked = async (s: Work, suffix: string, problems: readonly Problem[]): Promise<Recheck> => {
    const r = await run<Recheck>(
      s,
      law +
        `RECHECK ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. You wrote none of this code. A review found these problems and a repair followed: ${JSON.stringify(problems)}. ` +
        `1) Repeat the evidence of each one at the branch head: is it gone? 2) Run ${s.verify!.test_commands}. 3) Read what changed since ${s.checked ?? "the review"} (git log and git diff there): did the repair bring a new problem? ${PROBLEMS}` +
        "Return in problems those still there, under the same title, and any new one. Set full_check when the repair changed behaviour beyond these problems, or so much code that the earlier verification no longer describes the branch: then the whole branch is verified and reviewed again and you need not go on. " +
        `status=red only if a test fails. Fix nothing.${remoteNote} Report the commit you checked in head_sha.`,
      { label: `recheck-${s.item.slug}${suffix}`, phase: "Review", schema: schemas.recheck },
    );
    if (r === null) throw new Error("no answer at recheck");
    return r;
  };

  const write: ((s: Work) => Promise<Work>)[] = [
    async (s) => {
      if (s.research === null || s.research!.status !== "ok") return { ...s, impl: null };
      const cont = s.retry ?? (s.item.continue_branch ? { branch: s.item.continue_branch, why: s.item.continue_why ?? "see the ledger's in_progress entry", attempt: 0 } : undefined);
      const impl = await run<Stage>(
        s,
        law +
          (cont
            ? `CONTINUE ${s.item.slug} (${s.item.kind}), attempt ${cont.attempt + 1}: check out the existing branch ${cont.branch} in ${cont.worktree ? `its worktree ${cont.worktree} (work there; if it is gone, add it again)` : "this worktree (or in the worktree git worktree list shows for it: then work there and add none)"} (never a new branch; merge ${branch} into it first if it moved). The last attempt stopped at: ${cont.why}. Fix exactly that first — a speed shortfall is not a failure here, Optimize works on it after Verify. `
            : `IMPLEMENT ${s.item.slug} (${s.item.kind}), the CPU path with its tests and its documentation, on a new branch ${branchPrefix}${s.item.slug} from ${branch}. `) +
          scopeOf(s.item) +
          `The plan below was made before other items were merged: check it against the files as they are now. Algorithm: ${s.research!.algorithm}. Oracle sources: ${s.research!.oracle_files}. Plan: ${s.research!.plan}. Make it fast from the start: ${s.research!.optimizations ?? "follow the oracle's layout"}. ` +
          `Write or update the spec first if the rules ask for one. Implement, add the unit tests for exactly this change, ${["perf", "refactor"].includes(s.item.kind) ? "keep results bit-for-bit or within the existing tolerance, " : `add the oracle pin (${s.research!.pin_command ?? "offline"}) and its regression case, `}` +
          "structure the code so the other backends plug in behind the same interface, build only the targets you touched, and commit on the branch. status=green only if that scoped build succeeded (speed does not decide status here); put the exact build command in build_command. Say in docs what you wrote for users, or why nothing was needed. Return worktree_path, branch and head_sha.",
        { label: `impl-${s.item.slug}`, phase: "Implement", schema: schemas.stage, worktree: !cont?.worktree },
      );
      return { ...s, impl };
    },
    async (s) => {
      if (!green(s.impl) || !s.impl!.worktree_path) return { ...s, ports: [] };
      const ports: NonNullable<Work["ports"]> = [];
      for (const name of s.required.filter((n) => n !== "cpu")) {
        const spec = usable.find((b) => b.name === name);
        const p = await run<Stage>(
          s,
          law +
            `PORT ${s.item.slug} to ${name} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. ` +
            `Design: ${s.research!.backend_design ?? "follow the CPU path's interface"}. Build: ${spec?.build ?? "the project's " + name + " configuration"}. ` +
            `Implement the ${name} path behind the CPU path's interface, with a test that compares it with the CPU path on the same input. Do not just transliterate the CPU loops: design for the device (an algorithm of its own is allowed)${gpuMinSpeedup > 0 ? `, aiming at ${gpuMinSpeedup}x faster than the CPU path` : ""}; the CPU path's results are the reference. ` +
            (spec && where(spec) === "local"
              ? `Build it and run that test on the ${name} device. `
              : spec && where(spec) === "remote"
                ? localOn
                  ? `No ${name} device here: compile locally if the toolchain allows, then build and run that test as a Tack compute job (REMOTE COMPUTE).${remoteNote} `
                  : `Build it and run that test as a Tack compute job (REMOTE COMPUTE), never on this host.${remoteNote} `
                : `No ${name} device anywhere: build it (compile and link must pass) and say the test is untested on device. `) +
            `Say in the documentation of this feature that it runs on ${name}, with its limits there. ` +
            "Commit on the branch. status=green only if it built" +
            (spec && where(spec) !== "build-only" ? " and its test passed" : "") +
            "; being slower than the CPU path is not a failure here (Optimize closes that gap), report the timing in the summary.",
          { label: `port-${s.item.slug}-${name}`, phase: "Port", schema: schemas.stage },
        );
        ports.push({ backend: name, result: p });
        if (!green(p)) break;
      }
      return { ...s, ports };
    },
    // Check: verify, then review, by agents that wrote none of it. What they find is repaired and checked again, as often as the item's rounds allow.
    async (s) => {
      if (!green(s.impl) || s.ports!.some((p) => !green(p.result))) return { ...s, verify: null };
      let limit = roundsOf(s.item);
      let unread = true;
      let work: Work = { ...s, repairs: 0, suggestions: [] };
      let open: Problem[] = [];
      let whole = true;
      for (;;) {
        const round = work.repairs!;
        const suffix = round > 0 ? `-r${round}` : "";
        let found: string;
        if (whole) {
          const { verify, fault } = await verified(work, suffix);
          work = { ...work, verify, fault, checked: verify?.head_sha };
          // Repair is for red code: a verifier that died, was blocked or broke the rules says nothing about it.
          if (verify === null || verify.status === "blocked" || usedForbidden(verify.test_commands)) return work;
          if (fault === undefined && reviewOn) {
            const review = await reviewed(work, suffix, open);
            const { open: next, faults } = sift(work, "review", review.problems);
            open = next;
            // The first review of an item whose rounds went into red tests: what it finds gets one repair too.
            if (unread && round > 0 && open.length > 0) limit = Math.max(limit, round + 1);
            unread = false;
            work = { ...work, faults, suggestions: review.suggestions.slice(0, 6) };
          } else open = [];
          found = `An independent verification found: ${fault}. Its report: ${verify.summary || "none"}. Its commands: ${verify.test_commands || "none"}.`;
        } else {
          const again = await rechecked(work, suffix, open);
          if (again.full_check) {
            log(`${s.item.slug}: the repair changed more than the problems: checked as a whole again`);
            whole = true;
            continue;
          }
          const { open: next, faults } = sift(work, "recheck", again.problems);
          open = next;
          // A red test outdates the earlier verification: after its repair the whole branch is checked again.
          work = { ...work, faults, checked: again.head_sha ?? work.checked, fault: again.status === "green" ? undefined : `recheck: ${again.summary}` };
          if (again.status === "blocked") return work;
          found = `A check of the last repair found: ${again.summary}. ${open.length > 0 ? asked(open) : ""}`;
        }
        if (work.fault === undefined && open.length === 0) return work;
        if (round >= limit || low()) return { ...work, spent: round >= limit, ...(work.fault === undefined && { unresolved: open }) };
        const titles = work.fault !== undefined ? ["the failing verification"] : open.map((problem) => problem.title);
        log(`${s.item.slug}: ${work.fault !== undefined ? "verification red" : "review"}, repair round ${round + 1}/${limit}: ${work.fault ?? titles.join("; ")}`);
        const fixed = await repair(work, round + 1, "Verify", work.fault !== undefined ? found : asked(open), titles);
        work = { ...work, repairs: round + 1, tried: counted(work, titles) };
        if (!green(fixed)) return { ...work, ...(work.fault === undefined && { unresolved: open }) };
        whole = work.fault !== undefined;
      }
    },
    async (s) => {
      if (!s.verify || s.fault !== undefined || s.unresolved !== undefined) return { ...s, rounds: [] };
      const rounds: NonNullable<Work["rounds"]> = [];
      // Each speed suggestion of the review gets a round of its own, within max_optimize_rounds.
      const ideas = s.suggestions!.filter((x) => x.area === "performance" && x.when === "now");
      const planned = Math.max(optimizeRounds, Math.min(ideas.length, maxOptimizeRounds));
      let misses = 0;
      let waits: string[] | undefined;
      let cpuT = byName(s.verify!.backends, "cpu")?.t_s;
      const tOracle = s.verify!.t_oracle_s;
      const gpuT: Record<string, number> = Object.fromEntries(
        s.required
          .filter((n) => n !== "cpu")
          .flatMap((n) => {
            const r = byName(s.verify!.backends, n);
            return r?.ran === true && r.t_s ? [[n, r.t_s]] : [];
          }),
      );
      // Below the speed gate (CPU vs oracle, or a GPU losing to CPU) the item keeps optimizing past optimize_rounds, up to max_optimize_rounds.
      const cpuBehind = () => againstOracle(s.item) && s.verify!.perf_exempt !== true && Boolean(cpuT && tOracle && tOracle / cpuT < oracleSpeedup("cpu"));
      const gpuOracle = againstOracle(s.item) && tOracle;
      const gpuBehind = () => (s.verify!.perf_exempt === true || !cpuT ? [] : Object.entries(gpuT).filter(([n, t]) => cpuT! / t < gpuMinSpeedup || (gpuOracle && tOracle / t < oracleSpeedup(n))));
      const behind = () => cpuBehind() || gpuBehind().length > 0;
      for (let round = 1; s.item.kind !== "tooling" && (round <= planned || (behind() && round <= maxOptimizeRounds)) && !low(); round += 1) {
        const target =
          (cpuBehind()
            ? `SPEED TARGET: the CPU path must run at least ${oracleSpeedup("cpu")}x faster than ${oracle}; it is now ${pace(tOracle! / cpuT!, oracle)}. Work on the CPU path until it is. `
            : "") +
          gpuBehind()
            .map(
              ([n, t]) =>
                `SPEED TARGET: the ${n} path must run at least ${gpuMinSpeedup}x faster than the CPU path${gpuOracle ? ` and ${oracleSpeedup(n)}x faster than ${oracle}` : ""}; it is now ${pace(cpuT! / t, "cpu")}${gpuOracle ? ` and ${pace(tOracle / t, oracle)}` : ""}. Work on the ${n} path until it is. `,
            )
            .join("");
        const o: Optimize | null = await run<Optimize>(
          s,
          law +
            `OPTIMIZE ${s.item.slug} round ${round} in worktree ${s.impl!.worktree_path}; cd there. Backends that run here: ${s.required.filter((n) => runnable.includes(n)).join(", ")}. ${target}` +
            `Profile the benchmark (${s.item.benchmark ?? "the item's benchmark"}) on the backend where it matters most, find the hotspot, and make ONE change aimed at it (${ideas[round - 1] ? `an independent review suggests this one, check it against the profile first: ${JSON.stringify(ideas[round - 1])}` : `ideas: ${s.research!.optimizations ?? "the oracle's own tricks"}`}). ` +
            `${remoteNote} Re-run exactly these commands: ${s.verify!.test_commands}. Time the benchmark before and after on that backend (best of 3, warm). ` +
            `Commit only if the tests pass and accuracy holds; then report committed=true with the commit, t_before_s, t_after_s, backend, accuracy_ok. If the change does not help, discard it (git checkout -- . and remove new files) and report committed=false. Wipe profiler output you wrote. Earlier rounds: ${JSON.stringify(rounds.map((r) => r.note))}.`,
          { label: `optimize-${s.item.slug}-${round}`, phase: "Optimize", schema: schemas.optimize },
        );
        const kept = roundKept(o);
        if (kept.revert && o?.commit) {
          await run<unknown>(s, law + `REVERT in worktree ${s.impl!.worktree_path}: git revert --no-edit ${o.commit} (the optimize round did not qualify: ${kept.note}), then rerun ${s.verify!.test_commands}. Return status and summary.`, {
            label: `revert-${s.item.slug}-${round}`,
            phase: "Optimize",
            schema: schemas.simple,
          });
        }
        rounds.push({ round, kept: kept.keep, note: kept.note });
        const tuned = String(o?.backend ?? "").toLowerCase();
        if (kept.keep && o?.t_after_s && tuned === "cpu") cpuT = o.t_after_s;
        else if (kept.keep && o?.t_after_s && tuned in gpuT) gpuT[tuned] = o.t_after_s;
        misses = kept.keep ? 0 : misses + 1;
        // Another round would meet the same obstacle.
        if (o?.status === "blocked") {
          waits = o.waits_for;
          break;
        }
        if (misses >= (behind() ? 3 : 2)) break;
      }
      return { ...s, rounds, waits, untried: ideas.slice(rounds.length) };
    },
    async (s) => {
      if (!s.verify || s.fault !== undefined || s.unresolved !== undefined) return { ...s, simplify: null };
      const design = s.suggestions!.filter((x) => x.area === "architecture" && x.when === "now");
      const simp = await run<Simplify>(
        s,
        law +
          `SIMPLIFY ${s.item.slug} in worktree ${s.impl!.worktree_path}: only the diff of ${s.impl!.branch} against ${branch}. ` +
          "Remove duplication across backends (shared host code, one interface), pass-through wrappers, dead parameters, debug output and leftover profiling hooks; keep behaviour. " +
          (design.length
            ? `An independent review made these suggestions for this branch: ${JSON.stringify(design)}. Apply each one that is right and stays inside this diff; report every one in review with taken and why (what is wrong with it, or why it is larger than this branch). Where one changes what a user sees, its documentation goes with it. `
            : "") +
          "Re-run exactly these commands and nothing else, then time the benchmark once more on every backend that runs: " +
          s.verify!.test_commands +
          "." +
          remoteNote +
          " Commit. status=green only if they pass; slow timings never make it red. Then time the benchmark on every backend that runs and the oracle, same threads and input, best of 3 warm: report backends (t_s each) and t_oracle_s, or in no_oracle_time why ${oracle} cannot run it at all. These final timings decide the speed gate. Report the branch head in head_sha.",
        { label: `simplify-${s.item.slug}`, phase: "Simplify", schema: schemas.simplify },
      );
      const timed = gates.finalTimings(s.verify!, simp);
      const speed = speedVerdict(s.item, s.required, timed);
      // What the branch did not take goes to the ledger with the reason; the ledger step drops what the reason refutes.
      const answers = simp?.review ?? [];
      const left = design.filter((x) => answers.find((one) => one.title === x.title)?.taken !== true).map((x) => ({ ...x, not_taken: answers.find((one) => one.title === x.title)?.why ?? "not answered" }));
      const followUps = [...(s.faults ?? []), ...s.suggestions!.filter((x) => x.when === "later"), ...(s.untried ?? []), ...left];
      return { ...s, simplify: simp, speed, followUps };
    },
    async (s) => {
      if (!green(s.simplify) || !s.speed!.ok || usedForbidden(s.simplify!.test_commands)) return s;
      // The evidence belongs to the commit it was taken on: replay it when Optimize or Simplify moved the branch.
      const same = Boolean(s.verify!.head_sha) && s.verify!.head_sha === s.simplify!.head_sha;
      if (same) return { ...s, evidence: s.verify!.evidence ?? [] };
      const limit = roundsOf(s.item);
      let work = s;
      for (;;) {
        const round = work.repairs ?? 0;
        const c = await run<Confirm>(
          work,
          law +
            `CONFIRM ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there. You wrote none of this code. The branch changed after it was verified (Optimize, Simplify, repairs). Build its head, run ${s.verify!.test_commands} once and replay this evidence through the same public entry points: ${JSON.stringify(s.verify!.evidence ?? [])}. ` +
            `Save the new output under ${evidenceRoot}/${s.item.slug}/final/ and report it in evidence.${remoteNote} ${round > (s.repairs ?? 0) ? `A repair changed the code after its speed was judged: time the benchmark (${s.item.benchmark ?? "the item's benchmark"}) again on every backend that runs and ${oracle}, same threads and input, best of 3 warm, and report backends and t_oracle_s; slow timings never make it red. ` : "No timing: speed was judged before this step, so a missing or earlier timing never makes it red; leave timing commands out. "}A negative control breaks a copy on purpose: it passes when it fails as intended, so its nonzero exit never makes the head red; one that unexpectedly succeeds does. ` +
            (reviewOn ? `Then read what changed since ${work.checked ?? "it was verified"} (git diff there), documentation included: nobody but its author has seen it. ${PROBLEMS}` : "") +
            "Fix nothing. status=green only if every other command passed and every state still matches within the tolerance.",
          { label: `confirm-${s.item.slug}${round > (s.repairs ?? 0) ? `-r${round}` : ""}`, phase: "Simplify", schema: schemas.confirm },
        );
        const { open, faults } = sift(work, "confirm", reviewOn ? c?.problems : []);
        work = { ...work, confirm: c, ...(c?.backends && { speed: speedVerdict(s.item, s.required, gates.finalTimings(gates.finalTimings(s.verify!, s.simplify!), c)) }), evidence: c?.evidence ?? [], followUps: [...(s.followUps ?? []), ...faults.slice(s.faults?.length ?? 0)], faults };
        if (c === null || c.status === "blocked") return work;
        const failed = c.status !== "green";
        if (!failed && open.length === 0) return work;
        if (round >= limit || low()) return { ...work, spent: round >= limit, ...(!failed && { unresolved: open }) };
        const titles = failed ? ["the failing final check"] : open.map((problem) => problem.title);
        log(`${s.item.slug}: final check, repair round ${round + 1}/${limit}: ${failed ? c.summary : titles.join("; ")}`);
        const fixed = await repair(work, round + 1, "Simplify", failed ? `The final check found: ${c.summary}. Its commands: ${s.verify!.test_commands}. ${open.length > 0 ? asked(open) : ""}` : asked(open), titles);
        work = { ...work, repairs: round + 1, tried: counted(work, titles) };
        if (!green(fixed)) return { ...work, ...(!failed && { unresolved: open }) };
      }
    },
  ];

  return { research, write };
}
