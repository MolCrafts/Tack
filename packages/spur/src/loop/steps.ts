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
import type { Asked, Schemas } from "./schemas.js";
import type { Settings } from "./settings.js";
import type { Ground } from "./setup.js";
import type { Ran } from "./trunk.js";
import { type Item, type Merged, OWNER, type Problem, type ResourceLogEntry, type Review, type Stage, type Work } from "./types.js";

export interface StepsDeps extends Omit<Ground, "usableNames" | "remote"> {
  settings: Settings;
  schemas: Schemas;
  gates: Gates;
  ask: Ask;
  briefs: Briefs;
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
  /** What a job of this kind should ask for, and where; "" where work runs here. */
  resourceHint(slug: string, taskClass: ResourceClass, backend: string): string;
  /** What the jobs of a step used. */
  recordResources(slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined): void;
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
/** The title of a speed an item missed, among what its worker repairs. */
const SLOW = "slower than it must be";
/** How a time is taken, told only to those who take one. */
const TIMING =
  "TIMING: the smallest input whose time is clear of noise and mostly spent in what the item adds; find that size once and keep it. Both programs in one job, by turns, on the same input and as many threads as really compute in each (many stay on one until an option says otherwise). Two pairs are enough when both lie on the same side of the speed asked for. Check the result in the same run. Tune nothing for the benchmark alone.";
const HOLDS =
  "PROBLEMS are only two things. acceptance: the branch does not do what the item asks; quote the words. broken: something that worked no longer does, or a test, tolerance or benchmark was loosened. Each with evidence: what you ran and what it printed, or the lines. " +
  "Everything else, however right, goes in suggestions, at most five, and is not repaired here. None is a good answer.\n" +
  "A PROBLEM IS A TEST: commit one on the branch, where the project keeps such tests, that fails now and passes once the problem is mended; test names it with its command. One wrong input is seldom alone: try the others that the same rule decides, those it has to refuse and those it still has to take, and put them all in it, with what the item demands for each. The worker is to see the whole rule at once, not a case a round. Commit nothing else.";

/** Goes on in a conversation that knows the matter; where it cannot be opened, a new agent gets the whole prompt. */
const goingOn = (who: Worker | undefined, say: string): Pick<AgentCall, "resume"> => ({ resume: who && { ...who, say } });

const keyOf = ({ item, retry }: Work, label: string): string => stepKey(item.slug, retry, label);
/** The backends of an item besides the CPU. */
const devicesOf = ({ required }: Work): string[] => required.filter((name) => name !== "cpu");
const benchmarkOf = ({ benchmark = "the item's benchmark" }: Item): string => benchmark;
const itemOf = ({ slug, kind, title, rationale, acceptance, oracle_ref, files, entry_point, benchmark, closes, shared_cause, decision }: Item): string =>
  `THE ITEM: ${JSON.stringify({ slug, kind, title, rationale, acceptance, oracle_ref, files, entry_point, benchmark, ...(closes?.length && { closes, shared_cause }), decision })}\n\n`;
/** What the agents before this one found out, so that nobody looks for it again. */
const known = ({ builds, handover }: Work): string =>
  (builds ? `WHAT IT BUILDS ON, from those who made it: ${builds}\n\n` : "") + (handover ? `WHAT THE WORKER LEFT; it says where to look, not that it is right: ${handover}\n\n` : "");

export function itemSteps({ settings, schemas, gates, law, branch, usable, where, runnable, remoteNote, ask, briefs, lead, missing, worker, check, begun, base, resourceHint, recordResources, log, low, advice, roundsOf }: StepsDeps) {
  const { oracle, gpuMinSpeedup, branchPrefix, evidenceRoot, oracleSpeedup, minSpeedup } = settings;
  const forWorker = (s: Work) => `${law}\n${settings.writing}\n${settings.running}${STEP}${itemOf(s.item)}${briefs.text(s.item.area)}${known(s)}`;
  const forReviewer = (s: Work) => `${law}\n${settings.running}${STEP}${itemOf(s.item)}${briefs.text(s.item.area, true)}${known(s)}`;
  /** The program checks every commit of a worker: nobody runs that twice. */
  const checked = check === undefined ? "" : ` Tack runs \`${settings.merge!.check}\` on your commit right after you: do not run it, nor the complete suite.`;
  const jobNote = ({ slug }: Item, taskClass: ResourceClass, backend = "cpu"): string => `${remoteNote} ${resourceHint(slug, taskClass, backend)}`;

  /** The speed the item is held to, "" for none. */
  const speedOf = ({ item, required }: Work): string => {
    if (item.kind === "tooling") return "";
    if (item.kind === "perf") return `at least ${minSpeedup}x faster than ${branch}, built the same way (t_before_s)`;
    return [
      gates.againstOracle(item) && required.map((name) => `${name} at least ${oracleSpeedup(name)}x faster than ${oracle}`).join(", "),
      gpuMinSpeedup > 0 && required.length > 1 && `every GPU backend at least ${gpuMinSpeedup}x faster than the CPU path`,
    ].filter(Boolean).join("; and ");
  };
  const asked = (s: Work): Asked => ({ timed: speedOf(s) !== "", jobs: settings.clusters.length > 0, backends: ["cpu", ...devicesOf(s)] });

  /** One step of an agent. Whoever asks its lead has given up its place; answered, it goes on where it was. */
  const run = async <T extends Stage | Review>({ item, retry, pass, order }: Work, task: string, step: Omit<AgentCall, "prompt">, reuse?: (kept: T) => boolean): Promise<T | null> => {
    const { slug } = item;
    const told = advice(item, step.label);
    const prompt = task + told;
    const call = {
      ...step,
      item: slug,
      ...(!settings.said.effort && step.phase !== "Review" && { effort: order?.effort }),
      ...(step.resume && { resume: { ...step.resume, say: step.resume.say + told } }),
    };
    const key = stepKey(slug, retry, call.label);
    let last = key;
    let answer = await ask<T>(prompt, call, key, pass, reuse);
    for (let n = 1; answer?.status === "blocked" && answer.question?.stuck; n += 1) {
      const { question, summary } = answer;
      const ruling = n > QUESTIONS ? null : await lead(item, { kind: "question", key: `${key}-q${n}`, pass, asked: question.stuck, text: `${slug}: its ${call.phase === "Review" ? "reviewer" : "worker"} stopped: ${JSON.stringify(question)}. What it had done: ${summary}` });
      if (ruling?.decision !== "go_on") {
        answer = { ...answer, question: undefined, summary: `${summary} (${ruling === null ? `nobody answered its question: ${question.stuck}` : `its lead gave it up: ${ruling.text}`})`, ...(ruling === null && { waits_for: [OWNER] }) };
        break;
      }
      const said = `YOUR LEAD ANSWERS: ${ruling.text}\n\nYour question was: ${question.stuck}`;
      const before = worker(last);
      last = `${key}-a${n}`;
      answer = await ask<T>(
        `${prompt}\n\nThis step was begun: its agent committed what it had and asked its lead. ${said}\n\nLook first at what is committed and in the worktree, and go on from there.`,
        { ...call, label: `${call.label}-a${n}`, ...goingOn(before, `${said}\n\nGo on from where you were, and answer in the form your step asked for.`) },
        last,
        pass,
        reuse,
      );
    }
    recordResources(slug, call.phase, answer?.resource_logs);
    return answer;
  };

  /** Everything about an item but the check of it: research, code on every backend, tests, documentation, speed. */
  const work = async (s: Work): Promise<Work> => {
    const { item, retry, order } = s;
    const { slug } = item;
    const cont = retry ?? (item.continue_branch ? { branch: item.continue_branch, why: item.continue_why ?? "see its entry in the ledger", worktree: undefined } : undefined);
    const tree = `<repo>/.tack/worktrees/${slug}`;
    const goOn = cont && `The last attempt stopped at: ${cont.why}. Do exactly what that asks for; where your lead changed the design, replace the old one.${check === undefined ? ` Merge ${branch} first if it moved.` : ""}`;
    const at: Record<string, string> = { local: "device on this host", remote: "as a molq job", "build-only": "no device: compile and link only, and say it is untested" };
    const others = usable.filter(({ name }) => devicesOf(s).includes(name)).map((one) => `${one.name} (${at[where(one)]})`).join(", ");
    const speed = speedOf(s);
    const step = [
      cont
        ? `GO ON WITH ${slug} on its branch ${cont.branch}, in ${cont.worktree ? `its worktree ${cont.worktree}` : "the worktree git worktree list shows for it"} (none: git worktree add ${tree} ${cont.branch}). ${goOn}`
        : `DO ${slug}: git worktree add -b ${branchPrefix}${slug} ${tree} ${base(item)}, and work there. When another item has to bring something first, return blocked with waits_for before you make a branch.`,
      order?.text && `YOUR LEAD SAYS: ${order.text}`,
      "ALL OF IT IS YOURS: understand what is asked, look up how the reference or others do it where that decides what is right, design, write, test. How much of that it needs you judge yourself; a plain change needs the change and a test that fails without it. " +
        "Think of the input that comes in practice, not only of the one the item names. A demand nobody stated is none: refuse no input that worked before unless the item says so.",
      others && `It has to run on ${others} too: the CPU path first, then each compared with it on the same input.`,
      ["perf", "refactor"].includes(item.kind) && "Results stay as they are, within the existing tolerance.",
      item.kind === "tooling" && "It is tooling: change no product behaviour.",
      speed && `SPEED: ${speed}, on ${benchmarkOf(item)}. Time the first version that is right, and change the algorithm or data layout then. Return only when it is reached, or say what makes it impossible. ${TIMING}`,
      item.kind !== "tooling" && `Use what is new to a user once as they would, through ${item.entry_point || "its public entry point"}, on real input, with the command and its output in ${evidenceRoot}/${slug}/ (evidence).`,
      `At the end read your diff against the item, demand by demand, as a stranger would who looks for what is wrong; mend it, run the tests of all that the change reaches, format, lint and commit.${checked}${jobNote(item, "build")} green: all of it is done and its tests pass. Return worktree_path, branch, head_sha, test_commands and handover.`,
    ].filter(Boolean).join("\n");
    const label = `impl-${slug}`;
    const impl = await run<Stage>(
      s,
      forWorker(s) + step,
      { label, phase: "Implement", schema: schemas.stage(asked(s)), worktree: !cont?.worktree, ...goingOn(retry?.author, `${goOn} Same branch, same form of answer.`) },
      // It stopped for something that is there now.
      ({ status, branch: its, waits_for = [] }) => status !== "blocked" || Boolean(its) || waits_for.length === 0 || (item.decision === undefined && missing(waits_for).length > 0),
    );
    const done: Work = { ...s, impl, handover: impl?.handover || s.handover, author: worker(keyOf(s, label)) ?? retry?.author, reviewer: retry?.reviewer };
    // Carried on behind this check, the worktree holds what a later step was doing.
    return !green(impl) || !impl.worktree_path || begun(keyOf(s, `review-${slug}`)) ? done : quick(done, "");
  };

  /** The worker repairs what was found, in its own conversation. */
  const repair = async (s: Work, mark: string, found: string): Promise<Work> => {
    const label = `repair-${s.item.slug}${mark}`;
    const step = `REPAIR ${s.item.slug} in ${s.impl!.worktree_path} (branch ${s.impl!.branch}). ${found} Mend the cause, also where this change repeats it, and nothing else; loosen no test, tolerance or benchmark. Where a finding is wrong, leave the code and show why in summary. Run the tests named and those of what you touched, commit.${checked}${jobNote(s.item, "test")} green: mended, or shown to be wrong.`;
    const fixed = await run<Stage>(s, forWorker(s) + step, { label, phase: "Implement", schema: schemas.stage(asked(s)), ...goingOn(s.author, step) });
    if (fixed === null) throw new Error("no answer at repair");
    return { ...s, mended: fixed.summary, handover: fixed.handover || s.handover, author: worker(keyOf(s, label)) ?? s.author, fault: green(fixed) ? undefined : `repair: ${fixed.summary}` };
  };

  /** The project's own quick check, by program; what it finds the worker mends. */
  const quick = async (s: Work, mark: string): Promise<Work> => {
    let now = s;
    for (let slip = 1; check !== undefined && now.fault === undefined; slip += 1) {
      const ran = await check(now.impl!.worktree_path!);
      if (ran.ok) break;
      if (slip > SLIPS || low()) return { ...now, fault: `quick check: ${ran.output}` };
      now = await repair(now, `${mark}-quick${slip}`, `The project's quick check fails: ${ran.output}`);
    }
    return now;
  };

  /** The reviewer looks at the branch as it is now; `open` is what it held against it last time, `again` why it looks at the same code once more. */
  const reviewed = async (s: Work, mark: string, open: readonly Problem[], again?: string): Promise<Work> => {
    const { item, required } = s;
    const impl = s.impl!;
    const label = `review-${item.slug}${mark}`;
    const speed = speedOf(s);
    const times =
      speed &&
      `SPEED: ${speed}. The worker measured ${JSON.stringify({ backends: impl.backends, t_oracle_s: impl.t_oracle_s, oracle_threads: impl.oracle_threads })}. Time it on ${benchmarkOf(item)} at that size${item.kind === "perf" ? `, and ${branch} too (t_before_s)` : ""}; a slow time never makes the status red, Tack judges it. ${TIMING}`;
    const step = [
      `REVIEW ${item.slug} in ${impl.worktree_path} (branch ${impl.branch}, against ${branch}). You wrote none of it, and mend none of it. The worker's summary: ${impl.summary || "none"}`,
      `Read the diff and what it touches, once, and look for what is wrong: a demand of the item that is not met, input from practice that goes wrong, something that worked and no longer does. Run what settles a suspicion${devicesOf(s).some((name) => runnable.includes(name)) ? `, and its tests on ${required.filter((name) => runnable.includes(name)).join(" and ")}` : ""}, not what the worker ran already: ${JSON.stringify(impl.test_commands ?? "nothing it named")}${check === undefined ? "" : ", nor the project's quick check, which passed on this commit"}.`,
      times,
      HOLDS,
      `green: nothing you ran failed; red: a test or the accuracy fails, as problems says.${jobNote(item, "verify", devicesOf(s)[0])}`,
    ].filter(Boolean).join("\n");
    const say =
      again ??
      `The worker answers: ${s.mended ?? "the branch was changed"}. Look only at what changed since ${s.checked ?? "your report"}${open.length > 0 ? `, and whether these are gone or shown to be wrong: ${open.map(({ title }) => title).join("; ")}. Those still there go in problems under the same title` : ""}; a new problem only where that change made it: run your tests again, and look whether the repair went too far. One that was changed or taken out needs a reason that holds. ${times && open.some(({ title }) => title === SLOW) ? `${times} ` : ""}Answer in the same form, complete.`;
    const review = await run<Review>(s, forReviewer(s) + step + (mark && `\n\nIt was reviewed before. ${say}`), { label, phase: "Review", schema: schemas.review(asked(s)), ...goingOn(s.reviewer, say) });
    return { ...s, review, reviewer: worker(keyOf(s, label)) ?? s.reviewer, checked: review?.head_sha ?? s.checked, ...(review && { fault: gates.reviewFault(required, review), speed: gates.speedVerdict(item, required, review) }) };
  };

  /** Worker and reviewer, back and forth, until nothing holds the branch up or its rounds are used up. */
  const settled = async (start: Work, tag = ""): Promise<Work> => {
    if (!green(start.impl) || start.fault !== undefined) return start;
    const { item } = start;
    let now = await reviewed(start, tag, []);
    let timedAgain = false;
    for (let round = 1; ; round += 1) {
      const { review, fault, speed, repairs = 0 } = now;
      if (!review || review.status === "blocked" || gates.usedForbidden(review.test_commands)) return now;
      const { shown, unproven } = gates.proven(review.problems);
      if (unproven.length > 0) log(`${item.slug}: no evidence for ${unproven.map(({ title }) => title).join("; ")}: dropped`);
      const mark = `${tag}-r${round}`;
      const { ok, unfair, close, note } = speed!;
      if (fault === undefined && shown.length === 0 && !ok && (unfair || close) && !timedAgain && !low()) {
        timedAgain = true;
        log(`${item.slug}: timed again: ${note}`);
        now = await reviewed(now, mark, [], `The times ${unfair ? "do not compare" : "miss the speed by so little that noise may have done it"}: ${note}. Time them once more and answer in full.`);
        continue;
      }
      const open: Problem[] = ok || unfair ? shown : [...shown, { title: SLOW, kind: "acceptance", where: benchmarkOf(item), evidence: note, expected: speedOf(now), test: "" }];
      now = { ...now, open };
      if ((fault === undefined && open.length === 0) || repairs >= roundsOf(item) || low()) return now;
      log(`${item.slug}: to repair: ${[fault, ...open.map(({ title }) => title)].filter(Boolean).join("; ")}`);
      const mended = await repair({ ...now, repairs: repairs + 1 }, mark, `The reviewer found: ${fault ? `${fault}. ` : ""}${open.length > 0 ? `${JSON.stringify(open)} Its tests are on your branch and say all that is wanted: make them pass and weaken none. One that asks for something wrong you take out, and show in summary why.` : ""}`);
      const passed = begun(keyOf(now, `review-${item.slug}${mark}`)) ? mended : await quick(mended, mark);
      if (passed.fault !== undefined) return passed;
      now = await reviewed(passed, mark, open);
    }
  };

  /** The worker settles something about the merge of its branch, and says how much has to be checked again. */
  const settle = (s: Work, label: string, commit: string, step: string): Promise<Merged | null> =>
    ask<Merged>(forWorker(s) + step, { label, phase: "Deliver", schema: schemas.merged, item: s.item.slug, ...goingOn(s.author, step) }, keyOf(s, `${label}-${commit.slice(0, 9)}`));
  const treeOf = ({ impl }: Work): string => (impl!.worktree_path ? `the worktree ${impl!.worktree_path}` : "the item's worktree");

  /** A finished branch does not go into the target branch as it is. */
  const reconcile = (s: Work, found: string, turn: number, head: string) =>
    settle(s, `merge-${s.item.slug}-${turn}`, head,
      `MERGE ${s.item.slug}: its branch ${s.impl!.branch} is finished and does not go into ${branch}: ${found} In ${treeOf(s)} (add it again if it is gone): git merge ${branch}. ` +
      "Combine both sides so that each still does what it did; never drop the other side's change or loosen a test. " +
      `Where the check fails in the same way on ${branch} alone, change nothing and set elsewhere. Commit. ` +
      "rerun: nothing (only texts, registries or lists were in conflict), quick (both sides only added), affected (an interface or computing code was touched: run the tests of what uses it), all (two items work on the same data now). " +
      `red: the two contradict each other; say what has to change.${remoteNote}`);

  /** Its merge broke the target branch and later ones build on it: just that is repaired on top, and it goes in at once. */
  const mend = (s: Work, found: string, tests: readonly string[], merge: string) =>
    settle(s, `mend-${s.item.slug}`, merge,
      `REPAIR ${branch}, which ${s.item.slug} broke, and nothing else: it stays red until you are done. Its merge ${merge.slice(0, 12)} cannot be reverted, later work builds on it. What is wrong: ${found} ${tests.length > 0 ? `Failing: ${JSON.stringify(tests)}. ` : ""}` +
      `In ${treeOf(s)} on its branch ${s.impl!.branch} (add it again if it is gone): git merge ${branch}, mend the cause, run the failing tests, commit. Loosen no test, remove no feature. ` +
      `rerun: all when code that computes was changed, else affected. red: the failing tests do not pass; say why.${remoteNote}`);

  return { write: [work, settled] as ((s: Work) => Promise<Work>)[], reconcile, mend, checkAgain: (s: Work, turn: number) => settled({ ...s, repairs: 0, mended: `${branch} was merged into it and the conflict settled` }, `-m${turn}`) };
}
