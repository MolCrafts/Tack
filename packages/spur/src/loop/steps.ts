/**
 * What happens to one item. One worker does all of it in one conversation:
 * it finds out how, writes the code for every backend with its tests and
 * documentation, meets the speed, and repairs what is found. One reviewer
 * who wrote none of it checks the branch, and speaks with the worker
 * directly until nothing holds the merge up or the rounds are used up.
 * Whether an answer is good enough is ./gates.ts's to say, and what becomes
 * of the item ./lifecycle.ts's.
 */
import type { AgentCall, Worker } from "../core/engine.js";
import { STEP } from "../core/prompt.js";
import type { Briefs } from "./briefs.js";
import type { Ask } from "./calls.js";
import { type Gates, green } from "./gates.js";
import { stepKey } from "./journal.js";
import type { AskLead } from "./lead.js";
import type { ResourceClass } from "./pareto.js";
import type { Schemas } from "./schemas.js";
import type { Settings } from "./settings.js";
import type { Ran } from "./trunk.js";
import { type Backend, type Item, type Merged, OWNER, type Problem, type Question, type ResourceLogEntry, type Review, type Stage, type Work } from "./types.js";

export interface StepsDeps {
  settings: Settings;
  schemas: Schemas;
  gates: Gates;
  /** What every agent of the run is told first. */
  law: string;
  /** The branch work merges into. */
  branch: string;
  usable: readonly Backend[];
  where(backend: Backend): string;
  /** Backends whose tests can run somewhere. */
  runnable: readonly string[];
  remoteNote: string;
  ask: Ask;
  briefs: Pick<Briefs, "text">;
  lead: AskLead;
  /** Those of these items that the target branch does not have yet. */
  missing(slugs: readonly string[]): string[];
  /** The agent that took a step last: its conversation can be gone on with. */
  worker(key: string): Worker | undefined;
  /** The project's quick check of a worktree, where the run was given one. */
  check?(worktree: string): Promise<Ran>;
  /** An agent was asked for this step before, in this run or the one it carries on. */
  begun(key: string): boolean;
  /** Where a new branch starts: the last commit that passed every suite, or the target branch for work on something just merged. */
  base(item: Item): string;
  /** The cluster this item's jobs go to. */
  clusterFor?(slug: string, taskClass?: ResourceClass, backend?: string): string | undefined;
  /** What a job of this kind should ask for. */
  resourceHint?(slug: string, taskClass: ResourceClass, backend?: string): string;
  /** What the jobs of a step used. */
  recordResources?(slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined): void;
  log(message: string): void;
  /** The run can hardly pay for the items in flight: no further rounds. */
  low(): boolean;
  /** How often the code of this item may be repaired. */
  roundsOf(item: Item): number;
  /** What the chief tells every agent of the step with this label, "" for nothing. */
  advice(item: Item, label: string): string;
}

/** Questions one step may put to its lead. */
const QUESTIONS = 3;
/** Slips the quick check may find in a row; a program finds them in moments, so they cost no round. */
const SLIPS = 3;

export function itemSteps(deps: StepsDeps) {
  const { settings, schemas, gates, branch, usable, where, runnable, remoteNote, ask, briefs, lead, missing, worker, check, begun, base, clusterFor, resourceHint, recordResources, log, low, advice, roundsOf } = deps;
  const { oracle, gpuMinSpeedup, branchPrefix, evidenceRoot, oracleSpeedup, minSpeedup } = settings;
  const forWorker = `${deps.law}\n${settings.writing}\n${settings.running}${STEP}`;
  const forReviewer = `${deps.law}\n${settings.running}${STEP}`;
  /** Jobs whose use of the machine Tack learns from. */
  const jobs = settings.clusters.length > 0;

  const keyOf = (s: Pick<Work, "item" | "retry">, label: string): string => stepKey(s.item.slug, s.retry, label);
  /** Goes on in a conversation that knows the matter; where it cannot be opened, a new agent gets the whole prompt. */
  const goingOn = (who: Worker | undefined, say: string): Pick<AgentCall, "resume"> => (who === undefined ? {} : { resume: { ...who, say } });

  /** One step of an agent. Whoever asks its lead has given up its place; answered, it goes on where it was. */
  const run = async <T extends { status: string; summary: string }>({ item, retry, pass, order }: Work, task: string, asked: Omit<AgentCall, "prompt">, reuse?: (kept: T) => boolean): Promise<T | null> => {
    const told = advice(item, asked.label);
    const prompt = task + told;
    const call = {
      ...asked,
      ...(!settings.said.effort && order?.effort !== undefined && { effort: order.effort }),
      ...(told !== "" && asked.resume !== undefined && { resume: { ...asked.resume, say: asked.resume.say + told } }),
    };
    const key = stepKey(item.slug, retry, call.label);
    let answer = await ask<T & { question?: Question }>(prompt, { ...call, item: item.slug }, key, pass, reuse);
    for (let n = 1; answer?.status === "blocked" && answer.question?.stuck; n += 1) {
      const { question, summary } = answer;
      const ruling = n > QUESTIONS ? null : await lead(item, { kind: "question", key: `${key}-q${n}`, pass, asked: question.stuck, text: `${item.slug}: its ${call.phase === "Review" ? "reviewer" : "worker"} stopped: ${JSON.stringify(question)}. What it had done: ${summary}` });
      if (ruling?.decision !== "go_on") {
        answer = { ...answer, question: undefined, summary: `${summary} (${ruling === null ? "nobody answered its question" : "its lead gave it up"}: ${ruling?.text ?? question.stuck})`, ...(ruling === null && { waits_for: [OWNER] }) };
        break;
      }
      const before = worker(n === 1 ? key : `${key}-a${n - 1}`);
      const said = `YOUR LEAD ANSWERS: ${ruling.text}\n\nYour question was: ${question.stuck}`;
      answer = await ask<T & { question?: Question }>(
        `${prompt}\n\nThis step was begun: its agent committed what it had and asked its lead. ${said}\n\nLook first at what is committed and in the worktree, and go on from there.`,
        { ...call, resume: undefined, label: `${call.label}-a${n}`, item: item.slug, ...goingOn(before, `${said}\n\nGo on from where you were, and answer in the form your step asked for.`) },
        `${key}-a${n}`,
        pass,
        reuse,
      );
    }
    recordResources?.(item.slug, call.phase, (answer as { resource_logs?: readonly ResourceLogEntry[] } | null)?.resource_logs);
    return answer;
  };

  const jobNote = (item: Item, taskClass: ResourceClass, backend = "cpu"): string => {
    const hint = resourceHint?.(item.slug, taskClass, backend);
    if (hint) return `${remoteNote} ${hint}`;
    const picked = clusterFor?.(item.slug, taskClass, backend);
    return picked === undefined ? remoteNote : `${remoteNote} Use cluster ${picked} for every molq job of this item. `;
  };
  /** What the agents before this one found out, so that nobody looks for it again. */
  const known = ({ builds, handover }: Pick<Work, "builds" | "handover">): string =>
    (builds ? `WHAT IT BUILDS ON, from those who made it: ${builds}\n\n` : "") + (handover ? `WHAT THE WORKER LEFT; it says where to look, not that it is right: ${handover}\n\n` : "");
  const itemOf = ({ slug, kind, title, rationale, acceptance, oracle_ref, files, entry_point, benchmark, closes, shared_cause, decision }: Item): string =>
    `THE ITEM: ${JSON.stringify({ slug, kind, title, rationale, acceptance, oracle_ref, files, entry_point, benchmark, ...(closes?.length && { closes, shared_cause }), decision })}\n\n`;
  /** Whether something holds this item to a speed. */
  const timed = (s: Pick<Work, "item" | "required">): boolean => s.item.kind !== "tooling" && (s.item.kind === "perf" || gates.againstOracle(s.item) || (gpuMinSpeedup > 0 && s.required.some((name) => name !== "cpu")));
  const speedOf = (s: Pick<Work, "item" | "required">): string =>
    s.item.kind === "perf"
      ? `at least ${minSpeedup}x faster than ${branch}, built the same way (t_before_s)`
      : [gates.againstOracle(s.item) ? s.required.map((name) => `${name} at least ${oracleSpeedup(name)}x faster than ${oracle}`).join(", ") : "", gpuMinSpeedup > 0 && s.required.length > 1 ? `every GPU backend at least ${gpuMinSpeedup}x faster than the CPU path` : ""].filter(Boolean).join("; and ");
  const backendsOf = (s: Pick<Work, "required">): string =>
    s.required
      .filter((name) => name !== "cpu")
      .map((name) => {
        const spec = usable.find((one) => one.name === name);
        const at = spec === undefined ? "build-only" : where(spec);
        return `${name} (${at === "local" ? "device on this host" : at === "remote" ? "as a molq job" : "no device: compile and link only, and say it is untested"})`;
      })
      .join(", ");

  /** Everything about an item but the check of it: research, code on every backend, tests, documentation, speed. */
  const work = async (s: Work): Promise<Work> => {
    const { item, retry } = s;
    const cont = retry ?? (item.continue_branch ? { branch: item.continue_branch, why: item.continue_why ?? "see its entry in the ledger", worktree: undefined } : undefined);
    const tree = `<repo>/.tack/worktrees/${item.slug}`;
    const goOn = cont && `The last attempt stopped at: ${cont.why}. Do exactly what that asks for; where your lead changed the design, replace the old one.${check === undefined ? ` Merge ${branch} first if it moved.` : ""}`;
    const others = backendsOf(s);
    const study = s.order?.study?.trim();
    const step = [
      cont
        ? `GO ON WITH ${item.slug} on its branch ${cont.branch}, in ${cont.worktree ? `its worktree ${cont.worktree}` : "the worktree git worktree list shows for it"} (none: git worktree add ${tree} ${cont.branch}). ${goOn}`
        : `DO ${item.slug}: git worktree add -b ${branchPrefix}${item.slug} ${tree} ${base(item)}, and work there. When another item has to bring something first, return blocked with waits_for before you make a branch.`,
      s.order?.text && `YOUR LEAD SAYS: ${s.order.text}`,
      study && `LOOK UP FIRST: ${study}`,
      "HOW MUCH TO DO is yours to judge. The least is the change, a test that fails without it, and the tests around it; a plain change needs no more. Look up how others do it, design, document or time only where this item cannot do without. Begin where the item, your lead and the brief point: they have read the code.",
      others && `It has to run on ${others} too: the CPU path first, then each compared with it on the same input.`,
      ["perf", "refactor"].includes(item.kind) && "Results stay as they are, within the existing tolerance.",
      item.kind === "tooling" && "It is tooling: change no product behaviour.",
      timed(s) && `SPEED: ${speedOf(s)}, on ${item.benchmark ?? "the item's benchmark"}. Time the first version that is right, and change the algorithm or data layout then. Return only when it is reached, or say what makes it impossible. ${TIMING}`,
      `At the end format, lint and commit, and read your diff once as a stranger would.${jobNote(item, "build")} green: all of it is done and its tests pass. Return worktree_path, branch, head_sha, test_commands and handover.`,
    ].filter(Boolean).join("\n");
    const label = `impl-${item.slug}`;
    const impl = await run<Stage>(
      s,
      forWorker + itemOf(item) + briefs.text(item.area) + known(s) + step,
      { label, phase: "Implement", schema: schemas.stage({ timed: timed(s), jobs }), worktree: !cont?.worktree, ...goingOn(retry?.author, `${goOn} Same branch, same form of answer.`) },
      // It stopped for something that is there now.
      ({ status, branch: its, waits_for = [] }) => status !== "blocked" || Boolean(its) || waits_for.length === 0 || (item.decision === undefined && missing(waits_for).length > 0),
    );
    const done: Work = { ...s, impl, handover: impl?.handover || s.handover, author: worker(keyOf(s, label)) ?? retry?.author, reviewer: retry?.reviewer };
    // Carried on behind this check, the worktree holds what a later step was doing.
    return !green(impl) || !impl.worktree_path || begun(keyOf(s, `review-${item.slug}`)) ? done : quick(done, "");
  };

  /** The worker repairs what was found, in its own conversation. */
  const repair = async (s: Work, mark: string, found: string): Promise<Work> => {
    const label = `repair-${s.item.slug}${mark}`;
    const step = `REPAIR ${s.item.slug} in ${s.impl!.worktree_path} (branch ${s.impl!.branch}). ${found} Mend the cause, also where this change repeats it, and nothing else; loosen no test, tolerance or benchmark. Where a finding is wrong, leave the code and show why in summary. Test what it reaches, commit.${jobNote(s.item, "test")} green: mended, or shown to be wrong.`;
    const fixed = await run<Stage>(s, forWorker + itemOf(s.item) + briefs.text(s.item.area) + known(s) + step, { label, phase: "Implement", schema: schemas.stage({ timed: timed(s), jobs }), ...goingOn(s.author, step) });
    if (fixed === null) throw new Error("no answer at repair");
    return { ...s, mended: fixed.summary, handover: fixed.handover || s.handover, author: worker(keyOf(s, label)) ?? s.author, fault: green(fixed) ? undefined : `repair: ${fixed.summary}` };
  };

  /** The project's own quick check, by program; what it finds the worker mends. */
  const quick = async (s: Work, mark: string): Promise<Work> => {
    let now = s;
    for (let slip = 1; check !== undefined; slip += 1) {
      const ran = await check(now.impl!.worktree_path!);
      if (ran.ok) break;
      if (slip > SLIPS || low()) return { ...now, fault: `quick check: ${ran.output}` };
      now = await repair(now, `${mark}-quick${slip}`, `The project's quick check fails: ${ran.output}`);
      if (now.fault !== undefined) return now;
    }
    return now;
  };

  const HOLDS =
    "PROBLEMS are only two things. acceptance: the branch does not do what the item asks; quote the words. broken: something that worked no longer does, or a test, tolerance or benchmark was loosened. Each with evidence: what you ran and what it printed, or the lines. " +
    "Everything else, however right, goes in suggestions, at most five, and is not repaired here. None is a good answer.";

  /** The reviewer looks at the branch as it is now; `open` is what it held against it last time. */
  const reviewed = async (s: Work, mark: string, open: readonly Problem[], again?: string): Promise<Work> => {
    const { item, impl } = s;
    const label = `review-${item.slug}${mark}`;
    const times = timed(s)
      ? `SPEED: ${speedOf(s)}. The worker measured ${JSON.stringify({ backends: impl!.backends, t_oracle_s: impl!.t_oracle_s, oracle_threads: impl!.oracle_threads })}. Time it on ${item.benchmark ?? "the item's benchmark"} at that size${item.kind === "perf" ? `, and ${branch} too (t_before_s)` : ""}; a slow time never makes the status red, Tack judges it. ${TIMING}`
      : "";
    const step = [
      `REVIEW ${item.slug} in ${impl!.worktree_path} (branch ${impl!.branch}, against ${branch}). You wrote none of it, and change nothing in it. Look as hard as the change is hard: a few plain lines need their diff read and their test run.`,
      `1. Read the diff and what it touches. The worker's summary: ${impl!.summary || "none"}`,
      `2. ${check === undefined ? "" : "The project's quick check passed on this commit: do not repeat it. "}The worker ran ${JSON.stringify(impl!.test_commands ?? "nothing it named")}: run what the change reaches and that leaves out${item.kind === "tooling" ? "" : `, on ${s.required.filter((name) => runnable.includes(name)).join(" and ") || "cpu"}`}.`,
      `3. What is new to a user use once as they would, through ${item.entry_point || "its public entry point"}, with the command and its output in ${evidenceRoot}/${item.slug}/ (evidence).`,
      times,
      HOLDS,
      `green: what ran passes; red: a test or the accuracy fails.${jobNote(item, "verify", s.required.find((name) => name !== "cpu"))}`,
    ].filter(Boolean).join("\n");
    const say =
      again ??
      `The worker answers: ${s.mended ?? "the branch was changed"}. Look only at what changed since ${s.checked ?? "your report"}${open.length > 0 ? `, and whether these are gone or shown to be wrong: ${open.map(({ title }) => title).join("; ")}. Those still there go in problems under the same title` : ""}; a new problem only where that change made it. ${times && open.some(({ title }) => title === SLOW) ? `${times} ` : ""}Answer in the same form, complete.`;
    const review = await run<Review>(s, forReviewer + itemOf(item) + briefs.text(item.area, true) + known(s) + step + (mark === "" ? "" : `\n\nIt was reviewed before. ${say}`), { label, phase: "Review", schema: schemas.review({ timed: timed(s), jobs }), ...goingOn(s.reviewer, say) });
    return { ...s, review, reviewer: worker(keyOf(s, label)) ?? s.reviewer, checked: review?.head_sha ?? s.checked, ...(review !== null && { fault: gates.reviewFault(s.required, review), speed: gates.speedVerdict(item, s.required, review) }) };
  };

  /** Worker and reviewer, back and forth, until nothing holds the branch up or its rounds are used up. */
  const settled = async (start: Work, tag = ""): Promise<Work> => {
    if (!green(start.impl) || start.fault !== undefined) return start;
    let now = await reviewed(start, tag, []);
    let timedAgain = false;
    for (let round = 1; ; round += 1) {
      const { review, fault, speed, item } = now;
      if (review === null || review === undefined || review.status === "blocked" || gates.usedForbidden(review.test_commands)) return now;
      const { shown, unproven } = gates.proven(review.problems);
      if (unproven.length > 0) log(`${item.slug}: no evidence for ${unproven.map(({ title }) => title).join("; ")}: dropped`);
      const mark = `${tag}-r${round}`;
      if (fault === undefined && shown.length === 0 && speed !== undefined && !speed.ok && (speed.unfair || speed.close) && !timedAgain && !low()) {
        timedAgain = true;
        log(`${item.slug}: timed again: ${speed.note}`);
        now = await reviewed(now, mark, [], `The times ${speed.unfair ? "do not compare" : "miss the speed by so little that noise may have done it"}: ${speed.note}. Time them once more and answer in full.`);
        continue;
      }
      const slow: Problem[] = speed !== undefined && !speed.ok && !speed.unfair ? [{ title: SLOW, kind: "acceptance", where: item.benchmark ?? "the item's benchmark", evidence: speed.note, expected: speedOf(now) }] : [];
      const open = [...shown, ...slow];
      now = { ...now, open };
      if (fault === undefined && open.length === 0) return now;
      if ((now.repairs ?? 0) >= roundsOf(item) || low()) return now;
      log(`${item.slug}: to repair: ${[fault, ...open.map(({ title }) => title)].filter(Boolean).join("; ")}`);
      const mended = await repair({ ...now, repairs: (now.repairs ?? 0) + 1 }, mark, `The reviewer found: ${fault === undefined ? "" : `${fault}. `}${open.length > 0 ? JSON.stringify(open) : ""}`);
      const passed = mended.fault === undefined && !begun(keyOf(now, `review-${item.slug}${mark}`)) ? await quick(mended, mark) : mended;
      if (passed.fault !== undefined) return passed;
      now = await reviewed(passed, mark, open);
    }
  };

  /** A finished branch does not go into the target branch as it is: its worker settles that, and says how much has to be checked again. */
  const reconcile = async (s: Work, found: string, turn: number, head: string): Promise<Merged | null> => {
    const label = `merge-${s.item.slug}-${turn}`;
    const step =
      `MERGE ${s.item.slug}: its branch ${s.impl!.branch} is finished and does not go into ${branch}: ${found} In ${s.impl!.worktree_path ? `its worktree ${s.impl!.worktree_path}` : "its worktree"} (add it again if it is gone): git merge ${branch}. ` +
      "Combine both sides so that each still does what it did; never drop the other side's change or loosen a test. " +
      `Where the check fails in the same way on ${branch} alone, change nothing and set elsewhere. Commit. ` +
      "rerun: nothing (only texts, registries or lists were in conflict), quick (both sides only added), affected (an interface or computing code was touched: run the tests of what uses it), all (two items work on the same data now). " +
      `red: the two contradict each other; say what has to change.${remoteNote}`;
    return ask<Merged>(forWorker + itemOf(s.item) + briefs.text(s.item.area) + known(s) + step, { label, phase: "Deliver", schema: schemas.merged, item: s.item.slug, ...goingOn(s.author, step) }, keyOf(s, `${label}-${head.slice(0, 9)}`));
  };

  /** Its merge broke the target branch and later ones build on it: its worker repairs just that on top, and it goes in at once. */
  const mend = async (s: Work, found: string, tests: readonly string[], merge: string): Promise<Merged | null> => {
    const label = `mend-${s.item.slug}`;
    const step =
      `REPAIR ${branch}, which ${s.item.slug} broke, and nothing else: it stays red until you are done. Its merge ${merge.slice(0, 12)} cannot be reverted, later work builds on it. What is wrong: ${found} ${tests.length > 0 ? `Failing: ${JSON.stringify(tests)}. ` : ""}` +
      `In ${s.impl!.worktree_path ? `the worktree ${s.impl!.worktree_path}` : "the item's worktree"} on its branch ${s.impl!.branch} (add it again if it is gone): git merge ${branch}, mend the cause, run the failing tests, commit. Loosen no test, remove no feature. ` +
      `rerun: all when code that computes was changed, else affected. red: the failing tests do not pass; say why.${remoteNote}`;
    return ask<Merged>(forWorker + itemOf(s.item) + briefs.text(s.item.area) + known(s) + step, { label, phase: "Deliver", schema: schemas.merged, item: s.item.slug, ...goingOn(s.author, step) }, keyOf(s, `${label}-${merge.slice(0, 9)}`));
  };

  return { write: [work, settled] as ((s: Work) => Promise<Work>)[], reconcile, mend, checkAgain: (s: Work, turn: number) => settled({ ...s, repairs: 0, mended: `${branch} was merged into it and the conflict settled` }, `-m${turn}`) };
}

/** How a time is taken, told only to those who take one. */
const TIMING =
  "TIMING: the smallest input whose time is clear of noise and mostly spent in what the item adds; find that size once and keep it. Both programs in one job, by turns, on the same input and as many threads as really compute in each (many stay on one until an option says otherwise). Two pairs are enough when both lie on the same side of the speed asked for. Check the result in the same run. Tune nothing for the benchmark alone.";
/** The title of a speed an item missed, among what its worker repairs. */
const SLOW = "slower than it must be";
