/**
 * What happens to one item: Research, then the writing steps in order. Each
 * step is one agent call or a bounded round of them, and hands on what it
 * found; whether that is good enough is ./gates.ts's to say, and what becomes
 * of the item ./loop.ts's.
 */
import type { AgentCall, Worker } from "../core/engine.js";
import { STEP } from "../core/prompt.js";
import type { Briefs } from "./briefs.js";
import type { Ask } from "./calls.js";
import { byName, type Gates, green } from "./gates.js";
import type { AskLead } from "./lead.js";
import { type Handed, handedOver } from "./handover.js";
import { stepKey } from "./journal.js";
import type { ResourceClass } from "./pareto.js";
import type { Schemas } from "./schemas.js";
import type { Settings } from "./settings.js";
import type { Ran } from "./trunk.js";
import { type Backend, DECIDED, type Item, type Merged, type Optimize, OWNER, type Problem, type Question, type Recheck, type Research, type ResourceLogEntry, type Retry, type Review, type Ruling, type Simplify, type Stage, type Suggestion, type Verify, type Work } from "./types.js";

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
  briefs: Pick<Briefs, "text">;
  lead: AskLead;
  /** Those of these items that the target branch does not have yet. */
  missing(slugs: readonly string[]): string[];
  /** The agent that took a step last: its conversation can be gone on with. */
  worker(key: string): Worker | undefined;
  /** What the agents of an item handed on so far. */
  handovers(slug: string): Handed[];
  /** The project's quick check of a worktree, where the run was given one. */
  check?(worktree: string): Promise<Ran>;
  /** An agent was asked for this step before, in this run or the one it carries on. */
  begun(key: string): boolean;
  /** Record pre-step commit or clean dirty worktree before retrying a cut-off idempotent step. */
  prepareStep?(key: string, worktree: string | undefined): Promise<void>;
  /** Where a new branch starts: the last commit that passed every suite, or the target branch for work on something just merged. */
  base(item: Item): string;
  /** Zero-mutation conflict check (`git merge-tree`) between target and an item's branch before heavy steps. */
  wouldConflict?(itemBranch: string): Promise<string[] | undefined>;
  /** Dynamically balanced Pareto-optimal compute cluster for this item. */
  clusterFor?(slug: string, taskClass?: ResourceClass, backend?: string): string | undefined;
  /** Pareto allocation directive injected into job-running steps. */
  resourceHint?(slug: string, taskClass: ResourceClass, backend?: string): string;
  /** Ingest structured/raw job telemetry logs returned by a step into Spur's Pareto allocator. */
  recordResources?(slug: string, phase: string, entries: readonly ResourceLogEntry[] | undefined): void;
  log(message: string): void;
  /** The run can hardly pay for the items in flight: no further rounds. */
  low(): boolean;
  /** How often the code of this item may be repaired before it is skipped. */
  roundsOf(item: Item): number;
  /** What the chief tells every agent of the step with this label, "" for nothing. */
  advice(item: Item, label: string): string;
}

/** As many problems of other branches an author is told of, the latest ones. */
const FAULTS_TOLD = 20;
/** A fault that was repaired this often and is still there: the repairs share a wrong idea. */
const DOUBTFUL = 2;
/** Checks and repairs one step may go through, whatever they find. */
const TURNS = 8;
/** The title of a speed an item missed, among the problems its author repairs. */
const SLOW = "slower than it must be";
/** Questions one step may put to its lead. */
const QUESTIONS = 3;

export function itemSteps(deps: StepsDeps) {
  const { settings, schemas, gates, branch, usable, where, runnable, remoteNote, ask, briefs, lead, missing, worker, handovers, check, begun, prepareStep, base, wouldConflict, clusterFor, resourceHint, recordResources, log, low, advice, roundsOf } = deps;
  // The rounds that keep the ledger write it one at a time; an item's agents run side by side.
  const law = `${deps.law}The ledger is kept by Tack: never edit the ledger; what belongs in it goes in your summary.${STEP}`;
  const clusterNote = (slug: string, taskClass: ResourceClass = "custom", backend?: string): string => {
    const hint = resourceHint?.(slug, taskClass, backend);
    if (hint) return ` ${hint}`;
    const picked = clusterFor?.(slug, taskClass, backend);
    return picked === undefined ? "" : ` ASSIGNED CLUSTER: use cluster ${picked} for every molq job of this item (chosen by lowest queue load; sticky so incremental builds are reused). `;
  };
  const { oracle, gpuMinSpeedup, optimizeRounds, maxOptimizeRounds, speedBeside, branchPrefix, localOn, evidenceRoot, verifiers, reviewOn, oracleSpeedup } = settings;
  const { usedForbidden, evidenceVerdict, verifyFault, againstOracle, blocking, pace, roundKept } = gates;
  const usableNames = usable.map((b) => b.name);
  const run = async <T>({ item, retry, pass }: Pick<Work, "item" | "retry" | "pass">, task: string, asked: Omit<AgentCall, "prompt">, reuse?: (kept: T) => boolean): Promise<T | null> => {
    // Said in both: an agent that goes on in its conversation hears only `say`.
    const told = advice(item, asked.label);
    const prompt = task + told;
    const call = told === "" || asked.resume === undefined ? asked : { ...asked, resume: { ...asked.resume, say: asked.resume.say + told } };
    const key = stepKey(item.slug, retry, call.label);
    let answer: T | null = await ask<T>(prompt, { ...call, item: item.slug }, key, pass, reuse);
    // Whoever asks has given up its place; answered, it goes on where it was.
    for (let n = 1; ; n += 1) {
      const { question, status, summary } = (answer ?? {}) as { question?: Question; status?: string; summary?: string };
      if (!question?.stuck || status !== "blocked") break;
      const ruling = n > QUESTIONS ? null : await lead(item, { kind: "question", key: `${key}-q${n}`, pass, asked: question.stuck, text: `${call.phase} of ${item.slug} stopped: ${JSON.stringify(question)}. What it had done: ${summary ?? "it does not say"}` });
      // Finished work is not thrown back for the one thing that nobody may or can do now: it stays as it is and is written down. Review, verification and the lead's own acceptance still follow.
      const left = ruling !== null && ruling.decision !== "go_on" && question.rest_done === true;
      if (left) log(`${item.slug}: goes on without what its lead could not settle: ${question.stuck.slice(0, 200)}`);
      if (ruling === null || (ruling.decision !== "go_on" && !left)) {
        const why = ruling === null ? `nobody answered its question: ${question.stuck}` : `the lead gave it up: ${ruling.text}`;
        answer = { ...(answer as object), summary: `${summary ?? ""} (${why})`, ...(ruling === null && { waits_for: [OWNER] }) } as T;
        break;
      }
      const before = worker(n === 1 ? key : `${key}-a${n - 1}`);
      const said = `THE LEAD OF YOUR AREA ANSWERS: ${left ? "leave this one thing as it is, say in your summary what is left and why, and finish the step without it. " : ""}${ruling.text}\n\nYour question was: ${question.stuck}`;
      const next = await ask<T>(
        `${prompt}\n\nThis step was begun: its agent committed what it had and asked its lead. ${said}\n\nGo on from there: look first at what is committed and in the worktree.`,
        { ...call, label: `${call.label}-a${n}`, item: item.slug, ...(before !== undefined && { resume: { ...before, say: `${said}\n\nGo on with your step from where you were, and answer in the form it asked for. Leave question empty unless something else stops you.` } }) },
        `${key}-a${n}`,
        pass,
        reuse,
      );
      answer = next as Awaited<T> | null;
    }
    if (answer !== null && typeof answer === "object") {
      const logs = (answer as { resource_logs?: readonly ResourceLogEntry[] }).resource_logs;
      if (logs?.length) recordResources?.(item.slug, call.phase, logs);
    }
    return answer;
  };

  const scopeOf = (item: Item): string =>
    (item.closes?.length ? `It closes a group of gaps with one cause (${item.shared_cause || "see the ledger"}): ${item.closes.join(", ")}; fix the cause, and cover every one of them. ` : "") +
    (item.kind === "tooling" ? "This is tooling for the development loop: change no product behaviour, and loosen no test, tolerance, pin, benchmark or gate. " : "");

  /** The item as the census described it. */
  const itemOf = ({ title, rationale, acceptance, oracle_ref, files, entry_point, benchmark }: Item): string => `THE ITEM: ${JSON.stringify({ title, rationale, acceptance, oracle_ref, files, entry_point, benchmark })}\n\n`;
  /** What an agent that writes should know before it begins. */
  const given = (item: Item): string => `${itemOf(item)}${briefs.text(item.area)}${handedOver(handovers(item.slug))}`;
  /** The same for an agent that judges: where things are, and nothing of what the authors thought. */
  const factsOf = (item: Item): string => briefs.text(item.area, true);

  /** A wrong text costs a small check; wrong code costs a repair round. */
  const inCode = (problem: Problem): boolean => problem.kind === "bug" || problem.kind === "gate";
  /** Its repair may change what a timing said: wrong code, and code that breaks a rule, such as one against allocating in a loop. */
  const inTime = (problem: Problem): boolean => inCode(problem) || (problem.kind === "rule" && !/\.(?:md|rst|adoc|txt)\b/i.test(problem.where));
  /** What a program finds in seconds is no finding about the branch: such a slip has rounds of its own. */
  const quickly = (s: Work): boolean => s.fault?.startsWith("quick check") === true;
  /** The item was worked on as often as it may be: for its code all rounds count, whatever they were for; a text that stays wrong, and a slip, count by themselves. */
  const usedUp = (s: Work, open: readonly Problem[], titles: readonly string[]): boolean => {
    const most = roundsOf(s.item);
    const again = (title: string) => (s.tried?.[title] ?? 0) >= most;
    if (s.fault !== undefined) return quickly(s) ? titles.some(again) : (s.fixes ?? 0) >= most;
    return open.some((problem) => (problem.title === SLOW ? (s.tuned ?? 0) >= maxOptimizeRounds : inTime(problem) ? (s.fixes ?? 0) >= most : again(problem.title)));
  };
  const testsOf = (s: Work): string => s.verify?.test_commands || s.simplify?.test_commands || s.impl?.test_commands || "the tests this branch added or changed, and those of what it touches";
  /**
   * Nothing holds this item to a speed: no step shapes its code for that, so it is read and verified at once as soon as it is
   * written, and changed again only for a problem somebody showed.
   */
  const plain = (s: Pick<Work, "item" | "required" | "retry">): boolean =>
    s.retry?.tune === undefined &&
    (s.item.kind === "tooling" || (s.item.kind !== "perf" && !againstOracle(s.item) && (s.item.kind === "refactor" || optimizeRounds === 0) && !(gpuMinSpeedup > 0 && s.required.some((n) => n !== "cpu"))));
  /** The short way: written, then read and verified at once, and changed again only by its author. With `speed_beside` an item held to a speed goes it too: it is timed once its reader has nothing against the code, and a speed it misses is one more thing for its author to repair. */
  const short = (s: Pick<Work, "item" | "required" | "retry">): boolean => plain(s) || (speedBeside && s.retry?.tune === undefined);
  /** Slower than it must be, by times that compare: what its author has to repair. */
  const tooSlow = (s: Work): Problem[] =>
    plain(s) || s.speed === undefined || s.speed.ok || s.speed.unfair || !s.speed.speeds?.length
      ? []
      : [{ title: SLOW, kind: "gate", where: s.item.benchmark ?? "the item's benchmark", evidence: s.speed.note, expected: `the speed it needs, with the same accuracy. This is round ${(s.tuned ?? 0) + 1} of ${maxOptimizeRounds} for its speed, after which the item is given up: profile first, compare the hot part with what ${oracle} does there, and change in this one round everything the profile shows to cost too much, the algorithm, the data layout or the batching first. Then time both programs in one job, by turns, with the same threads and input`, pre_existing: false }];
  const keyOf = (s: Work, label: string): string => stepKey(s.item.slug, s.retry, label);
  /** Goes on in the conversation of an agent that knows the matter; where it cannot be opened, a new one gets the whole prompt. */
  const goingOn = (who: Worker | undefined, say: string): Pick<AgentCall, "resume"> => (who === undefined ? {} : { resume: { ...who, say } });
  /** An earlier step ended this attempt. */
  const over = (s: Work): boolean => !green(s.impl) || (s.ports ?? []).some((port) => !green(port.result)) || s.fault !== undefined || s.unresolved !== undefined || s.simplify === null || (s.simplify !== undefined && (!green(s.simplify) || usedForbidden(s.simplify.test_commands) !== undefined));

  /** The speed gate, by the newest times. */
  const judged = (s: Work, timed: Verify): Pick<Work, "timed" | "speed"> => ({ timed, speed: gates.speedVerdict(s.item, s.required, timed) });

  /** What reviews of this run held against other branches: who writes next need not make the same mistake. */
  const faulted = new Map<string, string>();
  const othersFaults = (slug: string): string => {
    const others = [...faulted].filter(([, from]) => from !== slug).map(([title]) => title);
    return others.length === 0 ? "" : `REVIEWS OF OTHER BRANCHES IN THIS RUN FOUND: ${others.slice(-FAULTS_TOLD).join("; ")}. Do not make these mistakes here. `;
  };

  const PROBLEMS =
    "PROBLEMS are what must be fixed before this branch may merge, and only these four. bug: a wrong result, or a failure a user would meet; its evidence is the exact command you ran and the output it printed. The input has to be one that occurs in the work this software is for: say in the evidence where it does, and that is a place, not a person thought up for it: a file, an example or a page of this project or of a public source that has such input, or the words of the acceptance or of a rule that ask for it (safety against hostile files, for one). Syntax, option values and objects that are possible and that nobody was seen to use are no problem of this branch: name the kind once as a suggestion. A number at the edge of what its type can hold, or a size, distance or strength no real case comes near, is no problem of this branch, however wrong the answer; it is a suggestion for later at most. " +
    "gate: a test, tolerance, pin, benchmark or check that was loosened, skipped or removed, or a new one that passes also where the rule it is there for is broken; its evidence is what was loosened, or the broken code it lets through. rule: the code, a test or a text breaks a rule the project wrote down about how these must be; its evidence is the rule's own words and its file. Name every place at once: where you find one, look for the same through all the code this change runs, also what it calls and did not write, and put all of them into that one problem; each one found later costs another repair and another timing. Rules about how work is published are not among them. " +
    "docs: something users read (a page, docstring, example, help text) says what the software does not do, or this branch adds or changes what users see and nothing they read says so; its evidence is the text and what running it shows. " +
    `Leave out what you could not show: without evidence it does not count. Set pre_existing where ${branch} has the same fault and this branch neither copied it nor made it reachable. An empty list is a good answer. Write a reproduction outside the worktree and change nothing in it. `;
  const asFault = (problem: Problem): Suggestion => ({ title: problem.title, area: "fault", when: "later", where: problem.where, problem: problem.evidence, change: problem.expected, benefit: `${branch} has this fault already` });

  /** Where the target branch moved into conflict with this one, whoever works on it next brings it in first: what is checked after that is what will be merged. "" where it did not. */
  const drift = async (slug: string, its: string | undefined, before: string): Promise<string> => {
    const files = its === undefined ? [] : ((await wouldConflict?.(its).catch(() => undefined)) ?? []);
    if (files.length === 0) return "";
    log(`${slug}: branch already conflicts with ${branch} in ${files.join(", ")}: resolved ${before}`);
    return `MERGE DRIFT: ${its} already conflicts with ${branch} in ${files.join(", ")}. Run \`git merge ${branch}\` in this worktree first, resolve the conflicts so that both sides still do what they did, and commit, before anything else. `;
  };

  /** One round of repair, by the author of the code; by somebody else where the author's repairs did not help. */
  const repair = async (s: Work, round: string, phase: string, found: string, titles: readonly string[]): Promise<Stage & Pick<Work, "author">> => {
    const stubborn = titles.filter((title) => (s.tried?.[title] ?? 0) >= DOUBTFUL);
    const step =
      `REPAIR ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. ${found} ${s.guidance ? `THE LEAD SAYS: ${s.guidance} ` : ""}${scopeOf(s.item)}` +
      (stubborn.length > 0
        ? `ATTACK THE PREMISE: ${stubborn.join("; ")} ${stubborn.length === 1 ? "is" : "are"} still there after ${DOUBTFUL} repairs. Read those commits, write down the one assumption they share, and make the observation that would come out differently if it were false, before you change anything. State both in the summary. `
        : "") +
      `Reproduce it first, find the cause and fix it in the product code; never loosen a test, tolerance, pin or benchmark to pass. Where the software is right and the documentation is wrong, correct the documentation; a repair that changes what a user sees updates it too. Mend everything that was found in this one round, and each kind of mistake wherever this change makes it or runs into it (the rest of the diff, and what it calls), not only at the place that was named; change nothing else. ${titles.includes(SLOW) || plain(s) ? "" : "Do not time the benchmark: whoever verifies the branch does that after you. "}Check all of it with one job (WORK IN LARGE STEPS).${remoteNote}${clusterNote(s.item.slug, "test")} Commit on the branch. status=green only if it built and the fault no longer reproduces; whoever found it looks again after you.`;
    const label = `repair-${s.item.slug}-${round}`;
    const fixed = await run<Stage>(s, law + given(s.item) + step, {
      label,
      phase,
      schema: schemas.stage,
      ...goingOn(stubborn.length > 0 ? undefined : s.author, `Agents who do not know your reasons looked at the branch. You know this code: read again only what changed since (git log) and what you need.\n\n${step}\n\nAnswer in the form this step asks for.`),
    });
    if (fixed === null) throw new Error("no answer at repair");
    return { ...fixed, author: worker(keyOf(s, label)) ?? s.author };
  };
  const counted = (s: Work, titles: readonly string[]): Record<string, number> => ({ ...s.tried, ...Object.fromEntries(titles.map((title) => [title, (s.tried?.[title] ?? 0) + 1])) });
  const asked = (problems: readonly Problem[]): string => `An independent review found what must be fixed before this branch may merge: ${JSON.stringify(problems)}.`;
  /** The problems of an answer that hold the branch up; the target branch's own faults are kept for the ledger. */
  const sift = (s: Work, by: string, problems: readonly Problem[] | undefined): { open: Problem[]; elsewhere: Problem[]; faults: Suggestion[] } => {
    const { open, elsewhere, unproven } = blocking(problems);
    for (const { title } of open) faulted.set(title, s.item.slug);
    if (open.length > 0) log(`${s.item.slug}: ${by} found ${open.map((problem) => `[${problem.kind}] ${problem.title}`).join("; ")}`);
    if (unproven.length > 0) log(`${s.item.slug}: ${by} gave no evidence for ${unproven.map((problem) => problem.title).join("; ")}: dropped`);
    return { open, elsewhere, faults: [...(s.faults ?? []), ...elsewhere.map(asFault)] };
  };

  /** Read once per item: a later attempt gets the same answer. */
  const research = async ({ item, retry }: { item: Item; retry?: Retry }): Promise<Work> => {
    const required = ["cpu", ...(item.backends ?? usableNames).filter((n) => n !== "cpu" && usableNames.includes(n))];
    const task = { item, pass: { at: -1 } };
    const mark = (name: string) => stepKey(item.slug, undefined, name);
    // The census of this version says itself whether a theory is needed; any other item is ordered by its lead.
    const read = begun(mark(`research-${item.slug}`)) && !begun(mark("order"));
    const order: Partial<Ruling> | null =
      item.theory !== undefined || item.continue_branch !== undefined || read
        ? { theory: item.theory, touches: item.touches }
        : await lead(item, { kind: "order", key: mark("order"), pass: task.pass, text: `${item.slug}. ${itemOf(item)}${item.decision ? `DECISION: ${item.decision}. ` : ""}Its backends: ${required.join(", ")}.` });
    if (order?.decision === "give_up") return { item, required, research: { status: "blocked", algorithm: "", oracle_files: "", plan: order.text! } };
    // What it was to wait for and never came was decided about since.
    const first = item.decision === undefined ? missing(order?.waits_for ?? []) : [];
    if (first.length > 0) return { item, required, research: { status: "blocked", algorithm: "", oracle_files: "", plan: order!.text ?? "", waits_for: first } };
    if (order?.theory === false)
      return { item, ...(retry !== undefined && { retry }), required, research: { status: "ok", algorithm: "", oracle_files: item.oracle_ref ?? "", plan: "", touches: order.touches, lead: order.text } };
    const theory = (again = "") => run<Research>(
      task,
      law +
        itemOf(item) +
        briefs.text(item.area) +
        (order?.text ? `THE LEAD ORDERS: ${order.text}\n\n` : "") +
        again +
        `RESEARCH ${item.slug} (${item.kind}): ${item.title}. Acceptance: ${item.acceptance}. Backends to deliver: ${required.join(", ")}. ${item.decision ? `DECISION: ${item.decision}. ` : ""}${scopeOf(item)}` +
        `Understand how ${oracle} does it: open its source (${item.oracle_ref ?? "locate it"}), name the files and functions, and explain the algorithm step by step with its cost. ` +
        "Then say how to make it fast: algorithmic shortcuts the oracle takes, data layout, batching, the library calls it relies on; and for every non-CPU backend the kernel decomposition, memory layout, host-device transfers and libraries to use. Name the benchmark with its size (SIZE in BENCHMARK), and what makes that size large enough. " +
        "If the oracle has no corresponding algorithm, or a better one exists, design it yourself: give the derivation, the cost, and how the pin still checks the same observable. " +
        `Write the plan as the steps a worker follows in this repo (CPU path first), and the offline command that produces the oracle pin. Another agent carries it out and has seen nothing of what you read: put into handover the places it will need, with what is there, so that it need not search again. In touches list every existing file the plan edits, and in rewrites only those it splits, moves, renames or restructures as a whole: other items may edit a file in touches at the same time and git merges them, but a file in rewrites is kept from everyone else until this item is merged. In changes name each existing function, class or kernel whose own lines it changes, as path#name. Prefer a plan that adds beside the existing code, with new code in files of its own. Look in ${branch} as it is now for everything the item builds on: what is missing there and belongs to another item is a prerequisite, and nobody begins this one before it is merged. Name the slugs of those items in waits_for (otherwise []). Edit nothing. status=blocked only if the observable itself cannot be pinned against the oracle or it cannot proceed until waits_for is merged.`,
      { label: `research-${item.slug}${again === "" ? "" : "-2"}`, phase: "Research", schema: schemas.research, readOnly: true,
        // It answered before, and that answer no longer holds.
        ...(again === "" && begun(mark(`research-${item.slug}`)) && goingOn(worker(mark(`research-${item.slug}`)), `Since your answer ${item.decision ? `this was DECIDED: ${item.decision}` : "what you waited for was merged"}. Look at ${branch} as it is now, and give the complete answer again, with the whole plan.`)) },
      // What it could not settle was decided since, or what it waited for is there now.
      ({ status, waits_for = [] }) => status === "ok" || (item.decision === undefined && (waits_for.length === 0 || missing(waits_for).length > 0)),
    );
    let found = await theory();
    let checked: Ruling | null = null;
    for (let turn = 1; found?.status === "ok" && turn <= 2; turn += 1) {
      checked = await lead(item, { kind: "plan", key: mark(`plan-${turn}`), pass: task.pass, text: `${item.slug}. ${itemOf(item)}THE PLAN: ${JSON.stringify(found)}` });
      if (checked?.decision !== "redo") break;
      if (turn === 1) found = (await theory(`YOUR LEAD SENT THE FIRST PLAN BACK: ${checked.text}\n\nThe first plan: ${JSON.stringify(found)}\n\n`)) ?? found;
    }
    if (found?.status === "ok" && checked?.decision === "give_up") found = { ...found, status: "blocked", plan: checked.text };
    const waits = [...new Set([...(found?.waits_for ?? []), ...(item.decision === undefined ? missing(checked?.waits_for ?? []) : [])])];
    return { item, ...(retry !== undefined && { retry }), required, research: found && { ...found, waits_for: waits, ...(checked?.text && { lead: checked.text }) } };
  };

  /**
   * The lead reads what was found before anybody repairs it: what it refuses, with a reason, is not repaired. Of `elsewhere`,
   * faults that the target branch has too, it takes what the item has to repair as well; left to the merge, that costs an attempt.
   */
  const ruled = async (s: Work, by: string, open: readonly Problem[], elsewhere: readonly Problem[] = []): Promise<{ work: Work; open: Problem[]; stop: boolean }> => {
    const refused = new Set((s.refused ?? []).map(({ title }) => title));
    const left = open.filter(({ title }) => !refused.has(title));
    if (left.length + elsewhere.length === 0) return { work: { ...s, guidance: undefined }, open: [], stop: false };
    const ruling = await lead(s.item, { kind: "report", key: stepKey(s.item.slug, s.retry, `report-${by}`), pass: s.pass, text: `${s.item.slug}, in worktree ${s.impl!.worktree_path}, branch ${s.impl!.branch}, against ${branch}. Found: ${JSON.stringify(left)}${elsewhere.length > 0 ? `. ${branch} HAS THESE TOO, and they are not repaired here unless you take them: ${JSON.stringify(elsewhere)}` : ""}` });
    if (ruling === null) return { work: { ...s, guidance: undefined }, open: left, stop: false };
    if (ruling.decision === "give_up") return { work: { ...s, unresolved: left, guidance: ruling.text }, open: left, stop: true };
    const no = (ruling.refused ?? []).filter(({ title, why }) => why.trim() !== "" && left.some((problem) => problem.title === title));
    const taken = elsewhere.filter(({ title }) => ruling.take?.includes(title));
    if (taken.length > 0) log(`${s.item.slug}: its lead has it repair as well: ${taken.map(({ title }) => title).join("; ")}`);
    const faults = s.faults?.filter(({ title }) => !taken.some((one) => one.title === title));
    return { work: { ...s, faults, guidance: ruling.text, ...(no.length > 0 && { refused: [...(s.refused ?? []), ...no] }) }, open: [...left.filter(({ title }) => !no.some((one) => one.title === title)), ...taken.map((problem) => ({ ...problem, pre_existing: false }))], stop: false };
  };

  /** Independent verifiers, one after another in the same worktree; the first fault ends the round. */
  const verified = async (s: Work, suffix: string, repaired: readonly Problem[], { beside = false, again }: { beside?: boolean; again?: Worker } = {}): Promise<{ verify: Verify | null; fault?: string; by?: Worker }> => {
    const label = `verify-${s.item.slug}`;
    // Run on this very commit by the author, and by Tack where the project has a quick check: a third time shows nothing new.
    const ran = beside && check !== undefined ? s.impl?.test_commands : undefined;
    const verifyOnce = (suffix: string, again?: Worker) => {
      const step =
        `VERIFY ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. You did not write this code: judge what it does, not what its author says. Backends: ${s.required.join(", ")} (devices: ${runnable.join(", ") || "cpu only"}). ${scopeOf(s.item)}` +
        (ran
          ? `1) Tack ran the project's quick check on this commit and it passed; its author ran ${JSON.stringify(ran)}. Do not run those again: run the tests the change can reach that they leave out, and the one regression case it owns, once. tests_ok says whether all of these pass. `
          : "1) Run the unit tests the change can reach (TESTS OF A STEP), and the one regression case it owns, on every backend that has a device. ") +
        (s.item.kind === "tooling"
          ? `2) Check the acceptance (${s.item.acceptance}): the tool or check catches the finding it is for and passes on the clean tree; report that as accuracy_ok on cpu. 3) Do not time it. `
          : `2) Accuracy: CPU against the offline ${oracle} pin; every other backend that ran against the CPU path and the pin; within the tolerance already used for that observable (${s.item.acceptance}); report max_error per backend and the tolerance. ` +
            (plain(s) ? "3) Nothing holds this item to a speed: do not time it. " : `3) Speed: on ${s.item.benchmark ?? "the item's benchmark"}, at the size its entry names and no other, time every backend that ran and ${oracle} in one job, by turns, with the same threads and input, as often as TIMING says. Submit that job together with the one that runs the tests, not after it; report t_s per backend and t_oracle_s${s.item.kind === "perf" ? `, and t_before_s per backend on ${branch} built the same way` : ""}. Where ${oracle} cannot run this calculation at all, say so in no_oracle_time and time the backends all the same. perf_exempt only when timing cannot mean anything on any backend (say why). `)) +
        `4) Drive it as a user would, on every backend that runs, through the public entry point (${s.item.entry_point || "find it: the public API, command or input file"}), not an internal setter, a test hook or the unit test${s.item.kind === "refactor" ? "; where the change is only to files of tests, benchmarks or tools, the command that runs those files is their public entry point" : ""}. For each backend save the command, its output and the resulting state under ${evidenceRoot}/${s.item.slug}/ (copy a remote job's results there) and report it in evidence with the path, checked to exist. If no public entry point reaches it, report no evidence and say so. Run the examples of the documentation this branch added or changed exactly as written: one that does not do what the text says makes the head red. ` +
        "5) Negative control: in a scratch copy, never in this worktree, break the change on purpose and show the check fails (negative_control). " +
        "6) Compare the diff with the target branch: name in gates_weakened any existing assertion, tolerance, pin, benchmark or map requirement it loosened that neither the acceptance nor PROJECT LAW asks for (one they ask for goes in the summary, with the words that ask for it), and in irreversible any effect a git revert would not undo. " +
        (repaired.length > 0 ? `7) These problems were found before and are said to be repaired: ${JSON.stringify(repaired)}. Return in problems each one that is still there, under the same title. ` : "") +
        (reviewOn ? `${repaired.length > 0 ? "8" : "7"}) ${beside ? "Another agent reads the diff: leave that to it, and return in problems what running the software shows." : `Read what changed since ${s.checked ?? "the review"} (git log and git diff there), documentation included: nobody but its author has seen it.`} ${PROBLEMS}` : "") +
        remoteNote +
        clusterNote(s.item.slug, "verify", s.required.find((n) => n !== "cpu") ?? "cpu") +
        ` A backend that ran nowhere: built=true, ran=false. Fix nothing in this step. status describes the head of this branch: a commit named in the acceptance or the ledger that later commits replaced is only a baseline, and its failures never make the head red. status=green only if every test that ran passed and accuracy held; slow timings never make it red (the workflow judges speed). ${plain(s) ? "" : "This is the last step before the merge: its timings, on every backend that runs and the oracle, decide the speed gate. "}Put every command in test_commands and the commit in head_sha. Keep the item's build directories for the next step.`;
      return run<Verify>(s, law + factsOf(s.item) + step, {
        label: `${label}${suffix}`,
        phase: "Verify",
        schema: schemas.verify,
        ...goingOn(again, `The branch was repaired after your report. Verify its new head. What the repair cannot have changed you need not do again: take it over from your first report, and give the complete answer.\n\n${step}`),
      });
    };
    const seen: Verify[] = [];
    let by: Worker | undefined;
    for (let n = 1; n <= verifiers; n += 1) {
      const its = `${suffix}${n > 1 ? `-v${n}` : ""}`;
      const v = await verifyOnce(its, n === 1 ? again : undefined);
      const fault = verifyFault(s.required, v, reviewOn);
      by = worker(keyOf(s, `${label}${its}`));
      if (fault !== undefined) return { verify: v, fault, by };
      seen.push(v!);
    }
    // Every verifier needs its own evidence: the weakest one decides.
    return { verify: seen.find((one) => !evidenceVerdict(s.required, one, one.evidence).ok) ?? seen[0]!, by };
  };

  /** A second pair of eyes: what must be fixed holds the merge up, what could be better goes to Optimize, Simplify and the ledger. */
  const reviewed = async (s: Work, beside = false): Promise<Review> => {
    const r = await run<Review>(
      s,
      law +
        itemOf(s.item) +
        factsOf(s.item) +
        `REVIEW ${s.item.slug} (${s.item.kind}): ${s.item.title}. Worktree ${s.impl!.worktree_path}; read the diff of ${s.impl!.branch} against ${branch} and the code around it; cd there for every command. You wrote none of this and start without its author's plan or reasons: form your own view of how it should be built first, then compare. It builds and its own tests pass; accuracy, speed and the public entry points are verified in full ${beside ? "by another agent at this moment" : "after this"}, so do not repeat its tests and do not look for style. ${scopeOf(s.item)}` +
        "THIS IS THE ONE FULL READING the branch gets: a later look covers only a repair, and what you miss now costs another repair and another timing. So take the time it needs, and name everything in this one answer. First write down for yourself the rules the project has for each kind of file in the diff (code, tests, benchmarks, documentation); then go through the diff and all the code it runs once for each of them. " +
        PROBLEMS +
        "Read the documentation as part of the diff: does it say what the software does now, is every new or changed behaviour in it, do its examples run as written? " +
        "Look for what its tests do not try. The acceptance gives examples of a rule, not the whole of it: put the rule into one sentence, follow the data it is about through every function this diff touches, from the public entry point to the result, and ask of each value used there what happens when it breaks the rule in a way no test tries (of a wrong type, changed without a word by a conversion or cast, missing, null, out of range, very large, very deep, together with another option). Try the likeliest ones. " +
        "THE SAME MISTAKE AGAIN: name the mistake this branch repairs, and look for it once more in the functions it touches: a place where it is still made is a problem of this branch, also where the item does not name it. " +
        "SUGGESTIONS are everything else that would make it better; they hold nothing up. " +
        "ARCHITECTURE: is the code in the right layer, does it reuse what the repository has, is one rule written twice (across backends, bindings, styles), is an interface wider or a file more tangled than needed, will the next feature of this family fit without a copy? " +
        `PERFORMANCE: algorithm and complexity, data layout, allocation, vectorisation and threading, host-device transfers; judge them by reading, a timing is not yours to take. Say where the cost grows faster with size than it does in ${oracle}: the benchmark is as small as it can be and does not show that. A benchmark larger than its question needs (SIZE) is a suggestion for this branch. ` +
        "Suggest only what a maintainer would accept: at most 6, the most valuable first, each with the place, the problem, the concrete change and what it gains. None is a good answer when the code is right. Never suggest a wider tolerance, a dropped check or a public API removal. Edit nothing in the repository. Report the commit you read in head_sha." +
        remoteNote,
      { label: `review-${s.item.slug}`, phase: "Review", schema: schemas.review, by: "rein" },
    );
    if (r === null) throw new Error("no answer at review");
    const now = r.suggestions.filter((x) => x.when === "now").length;
    log(`review of ${s.item.slug}: ${now} for this branch, ${r.suggestions.length - now} for later${r.suggestions.length ? `: ${r.suggestions.map((x) => `[${x.area}] ${x.title}`).join("; ")}` : ""}. ${r.summary}`);
    return r;
  };

  /** A small repair needs a small check: what it was for, and what it changed. `replay`: the branch was verified before, and the repair may have changed what that said. `tuned`: only its speed was worked on since. `finder` found the problems and looks again in its own conversation. */
  const rechecked = async (s: Work, suffix: string, problems: readonly Problem[], fault: string | undefined, replay: boolean, { tuned = false, finder, mark = "", by }: { tuned?: boolean; finder?: Worker; mark?: string; by?: "rein" } = {}): Promise<Recheck> => {
    const timing = `time the benchmark (${s.item.benchmark ?? "the item's benchmark"}) again on every backend that runs and ${oracle}, at the size its entry names, in one job, by turns, same threads and input, as often as TIMING says, and report backends and t_oracle_s${s.item.kind === "perf" ? `, and t_before_s per backend on ${branch} built the same way` : ""}; slow timings never make it red`;
    // A reviewer only reads: the tests of a repair are its author's, and Tack's quick check.
    const tests = by === undefined || check === undefined;
    const step =
      `RECHECK ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. You wrote none of this code. ${tuned ? `It was verified and only too slow (${s.retry!.why}); since then nothing but its speed was worked on` : `${fault !== undefined ? `A check failed (${fault})` : `An independent check found these problems: ${JSON.stringify(problems)}`}, and a repair followed`}. ` +
      `1) ${tuned ? `${timing[0]!.toUpperCase()}${timing.slice(1)}. ` : `Repeat ${fault !== undefined ? "that check" : "the evidence of each one"} at the branch head: is it gone? `}${tests && (tuned || fault !== undefined || problems.some(inCode)) ? `2) Run ${testsOf(s)}. ` : ""}3) Read what changed since ${s.checked ?? "that check"} (git log and git diff there): did ${tuned ? "that work" : "the repair"} bring a new problem? ${PROBLEMS}` +
      (replay
        ? `4) Replay this evidence through the same public entry points and report it in evidence, saved under ${evidenceRoot}/${s.item.slug}/final/: ${JSON.stringify(s.verify?.evidence ?? [])}${tuned ? "" : `; where the repair could change the speed, ${timing}`}. `
        : "") +
      "Return in problems those still there, under the same title, and any new one that the repair made. Still there means that the evidence that was given still shows it: another case of the same rule, which was wrong before the repair too, counts only where input of this project itself runs into it. " +
      (by === undefined
        ? "Set full_check when the repair changed behaviour beyond these problems, or so much code that the earlier check no longer describes the branch: then the whole branch is checked again and you need not go on. "
        : "Nobody reads the branch as a whole again: where the repair changed more than these problems, read all of that now, and before you call a broken rule mended look for the same in all the code this change runs. Name everything in this one answer; full_check stays false. ") +
      `status=red only if a test or that check fails. Fix nothing.${remoteNote} Report the commit you checked in head_sha.`;
    const r = await run<Recheck>(s, law + factsOf(s.item) + step, {
      label: `recheck-${s.item.slug}${mark}${suffix}`,
      phase: replay ? "Verify" : "Review",
      schema: schemas.recheck,
      ...(by !== undefined && { by }),
      ...goingOn(finder, `The branch was repaired after your report; you know it already, so read only what is new.\n\n${step}\n\nAnswer in the form this step asks for.`),
    });
    if (r === null) throw new Error("no answer at recheck");
    return r;
  };

  /** The code is fine, only the times do not compare or missed by a hair: they alone are taken again, once. */
  const timedAlike = async (s: Work, mark: string): Promise<Work> => {
    log(`${s.item.slug}: timed again: ${s.speed!.note}`);
    const again = await run<Simplify>(
      s,
      law +
        `RETIME ${s.item.slug} in worktree ${s.impl!.worktree_path} (branch ${s.impl!.branch}); cd there for every command. Its code is verified, ${s.speed!.unfair ? "its times are no comparison" : "and it missed the speed it needs by so little that noise of the machine may have done it"}: ${s.speed!.note}. ` +
        `Time the benchmark (${s.item.benchmark ?? "the item's benchmark"}) on every backend that runs and ${oracle}${s.item.kind === "perf" ? `, and each backend on ${branch} built the same way (t_before_s)` : ""}: in one job, by turns, same threads and input, with as many pairs as TIMING allows for a result near the speed that is asked for. Look at both programs while they run before you trust a time.${remoteNote} ` +
        `Report backends (t_s and threads each), t_oracle_s and oracle_threads. Change no code. status=green once the times are taken, however slow. Report the branch head in head_sha.`,
      { label: `retime-${s.item.slug}${mark}`, phase: "Verify", schema: schemas.simplify },
    );
    return again === null ? s : { ...s, ...judged(s, gates.finalTimings(s.timed ?? s.verify!, again)) };
  };

  /** The one complete check, of the code as it will be merged. What it finds is repaired and checked again, alone where that is enough. `had`: it had that check, and only its speed was worked on since, or what is `carried` was repaired. */
  const checked = async (s: Work, mark = "", had?: "tuned" | "amended"): Promise<Work> => {
    let work: Work = s;
    let open: Problem[] = s.carried ?? [];
    let whole = had === undefined;
    let finder: Worker | undefined;
    for (let turn = 0; ; turn += 1) {
      const suffix = `${mark}${turn > 0 ? `-r${turn}` : ""}`;
      if (whole) {
        const { verify, fault, by } = await verified(work, suffix, open);
        finder = by;
        work = { ...work, verify, fault };
        // Repair is for red code: a verifier that died, was blocked or broke the rules says nothing about it.
        if (verify === null || verify.status === "blocked" || usedForbidden(verify.test_commands)) return work;
        const found = sift(work, "verification", reviewOn ? verify.problems : []);
        const rule = await ruled({ ...work, faults: found.faults }, `verify${suffix}`, found.open);
        open = rule.open;
        work = { ...rule.work, evidence: verify.evidence ?? [], ...judged(work, verify), checked: verify.head_sha ?? work.checked };
        if (rule.stop) return work;
      } else {
        const first = had === "tuned" && turn === 0;
        const replay = first || work.fault !== undefined || open.some(inCode);
        const again = await rechecked(work, suffix, open, work.fault, replay, { tuned: first, finder });
        if (again.full_check) {
          log(`${work.item.slug}: the repair changed more than the problems: checked as a whole again`);
          whole = true;
          continue;
        }
        const found = sift(work, "recheck", again.problems);
        const rule = await ruled({ ...work, faults: found.faults }, `recheck${suffix}`, found.open);
        open = rule.open;
        work = {
          ...rule.work,
          checked: again.head_sha ?? work.checked,
          fault: again.status === "green" ? undefined : `recheck: ${again.summary}`,
          // Asked for no evidence, it may still show some of its own: that stands for its own check, not for the whole branch.
          ...(replay && again.evidence?.length && { evidence: again.evidence }),
          ...(again.backends?.length && judged(work, gates.finalTimings(work.verify!, again))),
        };
        if (again.status === "blocked" || rule.stop) return work;
      }
      if (work.fault === undefined && open.length === 0) return (work.speed?.unfair || work.speed?.close) && !low() ? timedAlike(work, mark) : work;
      const fixed = await mended(work, open, "Verify", turn, mark);
      work = fixed.work;
      if (fixed.stop) return work;
      // Red tests outdate the verification, and so does the target branch brought in: the whole branch is verified again.
      whole = work.fault !== undefined || fixed.drifted === true;
    }
  };

  /** What the author of a plain item may take along when something has to be repaired anyway. */
  const offered = (s: Work): string => {
    const now = short(s) && s.mended === undefined ? (s.suggestions ?? []).filter((x) => x.when === "now") : [];
    return now.length === 0 ? "" : ` The review also suggests, and holds nothing up for it: ${JSON.stringify(now)}. Take what is right and small and stays inside this diff, and say in the summary why not the others.`;
  };
  /** Repairs what a check found, or says that this attempt is over. */
  const mended = async (s: Work, open: readonly Problem[], phase: string, turn: number, mark = ""): Promise<{ work: Work; stop: boolean; drifted?: boolean }> => {
    const red = s.fault !== undefined;
    const titles = red ? [`failed: ${s.fault!.split(":")[0]}`] : open.map((problem) => problem.title);
    // A speed it missed is no fault of the code: the next attempt works on that alone.
    const wrong = open.filter(({ title }) => title !== SLOW);
    const held = { ...(!red && wrong.length > 0 && { unresolved: wrong }) };
    const spent = usedUp(s, open, titles) || turn >= TURNS;
    if (spent || low()) return { work: { ...s, spent, ...held }, stop: true };
    // Words alone use up no repair round.
    const counts = red || open.some(inCode);
    log(`${s.item.slug}: ${red ? s.fault : `${counts ? "to repair" : "to correct"}: ${titles.join("; ")}`}`);
    const report = s.verify && red && !s.fault!.startsWith("quick check") ? ` Its report: ${s.verify.summary || "none"}. Its commands: ${s.verify.test_commands || "none"}.` : "";
    const first = await drift(s.item.slug, s.impl?.branch, "with this repair");
    const fixed = await repair(s, `${phase === "Verify" ? "" : "review-"}${turn + 1}${mark}`, phase, `${first}${red ? `A check failed: ${s.fault}.${report} ` : ""}${open.length > 0 ? asked(open) : ""}${offered(s)}`, titles);
    const work = { ...s, repairs: (s.repairs ?? 0) + (counts ? 1 : 0), fixes: (s.fixes ?? 0) + ((red ? !quickly(s) : wrong.some(inTime)) ? 1 : 0), tried: counted(s, titles), ...(titles.includes(SLOW) && { tuned: (s.tuned ?? 0) + 1 }), author: fixed.author, mended: fixed.summary };
    return green(fixed) ? { work, stop: false, drifted: first !== "" } : { work: { ...work, ...held }, stop: true };
  };

  /** The project's own quick check, by program: what a machine finds in minutes takes no agent's reading. What it finds is repaired. */
  const quick = async (s: Work, mark = ""): Promise<{ work: Work; stop: boolean }> => {
    let work = s;
    for (let turn = 0; check !== undefined; turn += 1) {
      const ran = await check(work.impl!.worktree_path!);
      work = { ...work, fault: ran.ok ? undefined : `quick check: ${ran.output}` };
      if (ran.ok) break;
      const fixed = await mended(work, [], "Implement", turn, mark);
      work = fixed.work;
      if (fixed.stop) return { work, stop: true };
    }
    return { work, stop: false };
  };

  /** Its lead asks for something more before the merge: its author does that, and only the change is checked. */
  const amended = async (s: Work): Promise<Work> => {
    const ask: Problem = { title: "what its lead asks for before the merge", kind: "gate", where: s.impl!.branch ?? "the branch", evidence: s.retry!.why, expected: "all of it is done at the head of the branch", pre_existing: false };
    const fixed = await mended(s, [ask], "Verify", 0, "-lead");
    if (fixed.stop) return fixed.work;
    const passed = await quick(fixed.work);
    if (passed.stop) return passed.work;
    const work = await checked({ ...passed.work, fault: undefined, carried: [ask] }, "", "amended");
    return { ...work, followUps: work.faults ?? [] };
  };

  /** Several answers asked for at once: none is older than the others. When one breaks, the others are still waited for. */
  const atOnce = async <A, B>(s: Work, one: (s: Work) => Promise<A>, other: (s: Work) => Promise<B>): Promise<[A, B]> => {
    const passes = [s, s].map(({ pass }) => ({ at: pass?.at ?? -1 }));
    const [a, b] = await Promise.allSettled([one({ ...s, pass: passes[0]! }), other({ ...s, pass: passes[1]! })]);
    if (s.pass !== undefined) s.pass.at = Math.max(...passes.map(({ at }) => at));
    if (a.status === "rejected") throw a.reason;
    if (b.status === "rejected") throw b.reason;
    return [a.value, b.value];
  };

  /**
   * The short way of an item, behind its code: one agent reads it while another one runs it. Its author repairs what they
   * found, and each of the two looks again at its own findings. A timing takes far longer than a reading and says something
   * only about the code it ran: an item held to a speed is run once its reader has nothing more against the code.
   */
  const bothChecked = async (s: Work): Promise<Work> => {
    const reads = `review-${s.item.slug}`;
    const byTurns = !plain(s);
    const objects = (problems: readonly Problem[] | undefined): boolean => blocking(problems).open.some(inTime);
    const reading = async (its: Work) => (reviewOn ? reviewed(its, !byTurns) : undefined);
    const running = (its: Work) => verified(its, "", [], { beside: true });
    let review: Review | undefined;
    let ran: Awaited<ReturnType<typeof verified>> | undefined;
    if (byTurns) {
      review = await reading(s);
      if (!objects(review?.problems)) ran = await running(s);
    } else [review, ran] = await atOnce(s, reading, running);
    let verifier = ran?.by;
    let work: Work = { ...s, ...(ran !== undefined && { verify: ran.verify, fault: ran.fault }), reviewed: review?.summary, suggestions: review?.suggestions.slice(0, 6) ?? [], checked: ran?.verify?.head_sha ?? review?.head_sha ?? s.impl!.head_sha };
    let [read, seen] = [sift(work, "review", review?.problems), sift(work, "verification", reviewOn ? ran?.verify?.problems : [])];
    /** What the verifier has still to run, all of it or what was repaired since, and which of its findings that is about. */
    let owed: { whole: boolean; found: readonly Problem[] } | undefined = ran === undefined ? { whole: true, found: [] } : undefined;
    for (let turn = 0; ; turn += 1) {
      const { verify } = work;
      if (owed === undefined) {
        // Repair is for red code: a verifier that died, was blocked or broke the rules says nothing about it.
        if (!verify || verify.status === "blocked" || usedForbidden(verify.test_commands)) return work;
        work = { ...work, evidence: work.evidence ?? verify.evidence ?? [], ...(work.timed === undefined && judged(work, verify)) };
      }
      work = { ...work, faults: [...(work.faults ?? []), ...[...read.elsewhere, ...seen.elsewhere].map(asFault)] };
      // A lead has no say in the speed: it is measured against what the run asks for.
      const said = (list: readonly Problem[]) => list.filter(({ title }) => title !== SLOW);
      const rule = await ruled(work, `checks${turn > 0 ? `-r${turn}` : ""}`, said([...read.open, ...seen.open]), [...read.elsewhere, ...seen.elsewhere]);
      work = rule.work;
      if (rule.stop) return work;
      if (owed === undefined && !plain(s) && work.fault === undefined && rule.open.length === 0 && (work.speed?.unfair || work.speed?.close) && !low()) work = await timedAlike(work, turn > 0 ? `-r${turn}` : "");
      const slow = owed === undefined && work.fault === undefined ? tooSlow(work) : [];
      const open = [...rule.open, ...slow];
      const suffix = `-r${turn + 1}`;
      const red = work.fault;
      let drifted = false;
      if (red === undefined && open.length === 0) {
        if (owed === undefined) return work;
        // Its lead wants none of it changed: what the verifier owes is all that is left.
      } else {
        const fixed = await mended(work, open, "Verify", turn);
        work = fixed.work;
        drifted = fixed.drifted === true;
        if (fixed.stop) return work;
        const looked = ["-review", "-verify"].some((mark) => begun(keyOf(work, `recheck-${s.item.slug}${mark}${suffix}`))) || begun(keyOf(work, `verify-${s.item.slug}${suffix}`));
        // Carried on behind this check, the worktree holds what a later step was doing.
        if (!looked) {
          const passed = await quick(work, suffix);
          work = { ...passed.work, ...(!passed.stop && { fault: undefined }) };
          if (passed.stop) return work;
        }
        work = { ...work, fault: undefined };
      }
      const its = (from: typeof read) => rule.open.filter(({ title }) => [...from.open, ...from.elsewhere].some((one) => one.title === title));
      const [toRead, toRun] = [its(read), [...(owed?.found ?? []), ...its(seen), ...slow]];
      // Red tests outdate the verification: after their repair its report is made anew.
      const whole = red !== undefined || owed?.whole === true;
      // Its times and numbers are those of the code before the repair.
      const outdated = owed !== undefined || drifted || (!plain(s) && rule.open.some(inTime));
      const readAgain = async (now: Work) => (toRead.length === 0 ? undefined : rechecked(now, suffix, toRead, undefined, false, { finder: worker(keyOf(s, reads)), mark: "-review", by: "rein" }));
      const runAgain = async (now: Work): Promise<{ again?: Recheck; anew?: Awaited<ReturnType<typeof verified>> }> => {
        if (whole) return { anew: await verified(now, suffix, toRun, { again: verifier, beside: verifier === undefined }) };
        if (toRun.length === 0 && !outdated) return {};
        const again = await rechecked(now, suffix, toRun.length > 0 ? toRun : rule.open, undefined, outdated || toRun.some(inCode), { finder: verifier, mark: "-verify" });
        return again.full_check ? { anew: await verified(now, suffix, toRun) } : { again };
      };
      let reader: Awaited<ReturnType<typeof readAgain>>;
      let runner: Awaited<ReturnType<typeof runAgain>> = {};
      owed = undefined;
      if (byTurns) {
        reader = await readAgain(work);
        if (!objects(reader?.problems)) runner = await runAgain(work);
        else if (whole || outdated || toRun.length > 0) owed = { whole, found: said(toRun) };
      } else [reader, runner] = await atOnce(work, readAgain, runAgain);
      const { again, anew } = runner;
      if (anew !== undefined) {
        verifier = anew.by;
        work = { ...work, verify: anew.verify, timed: undefined, fault: anew.fault, evidence: anew.verify?.evidence ?? [] };
      } else if (again !== undefined)
        work = { ...work, ...(again.evidence?.length && { evidence: again.evidence }), ...(!plain(s) && again.backends?.length && judged(work, gates.finalTimings(work.timed ?? work.verify!, again))) };
      read = sift(work, "review", reader?.problems);
      seen = sift(work, "verification", reviewOn ? (anew?.verify?.problems ?? again?.problems) : []);
      const failed = [reader, again].find((one) => one !== undefined && one.status !== "green");
      if (failed !== undefined && work.fault === undefined && read.open.length + seen.open.length === 0) work = { ...work, fault: `recheck: ${failed.summary}` };
      work = { ...work, checked: anew?.verify?.head_sha ?? again?.head_sha ?? reader?.head_sha ?? work.checked };
      if (failed?.status === "blocked") return { ...work, fault: `recheck: ${failed.summary}` };
    }
  };

  /** Where the worktree of an item is made. */
  const treeOf = (item: Item): string => `<repo>/.tack/worktrees/${item.slug}`;

  const unlessShort = (step: (s: Work) => Promise<Work>) => async (s: Work): Promise<Work> => (short(s) || s.retry?.amend !== undefined ? s : step(s));
  /** A step that an attempt at the speed alone, or at what the lead asks for, leaves out: what it would do was done and checked. */
  const unlessTuned = (step: (s: Work) => Promise<Work>) => async (s: Work): Promise<Work> => (s.retry?.tune === undefined && s.retry?.amend === undefined ? step(s) : s);

  const write: ((s: Work) => Promise<Work>)[] = [
    async (s) => {
      const had = s.retry?.tune ?? s.retry?.amend;
      if (had !== undefined) {
        const { verify, ...rest } = had;
        const { summary, test_commands, head_sha, backends, t_oracle_s, oracle_threads } = verify;
        const work: Work = { ...s, ...rest, verify, timed: verify, tuned: s.retry!.tuned, ports: [], repairs: 0, suggestions: [], simplify: { status: "green", summary, test_commands, head_sha, backends, t_oracle_s, oracle_threads } };
        return s.retry!.amend === undefined ? work : amended(work);
      }
      if (s.research === null || s.research!.status !== "ok") return { ...s, impl: null };
      const cont = s.retry ?? (s.item.continue_branch ? { branch: s.item.continue_branch, why: s.item.continue_why ?? "see the ledger's in_progress entry", attempt: 0 } : undefined);
      const first = cont === undefined ? "" : await drift(s.item.slug, cont.branch, "as it is continued");
      const impl = await run<Stage>(
        s,
        law +
          given(s.item) +
          (cont
            ? `CONTINUE ${s.item.slug} (${s.item.kind}), attempt ${cont.attempt + 1}: check out the existing branch ${cont.branch} in ${cont.worktree ? `its worktree ${cont.worktree} (work there; if it is gone, add it again)` : `the worktree git worktree list shows for it; when it shows none, add one: git worktree add ${treeOf(s.item)} ${cont.branch}`} (never a new branch${check === undefined ? `; merge ${branch} into it first if it moved` : ""}). The last attempt stopped at: ${cont.why}. If the same thing stops you again, end at once with status=red or blocked and set same_obstacle: an agent that had no part in it decides then how it goes on. ${cont.why.startsWith("speed gate") ? `Tuning step by step did not reach it, so change what makes it slow: profile once, compare the hot part with what ${oracle} does there, and replace the algorithm, the data layout or the batching; time it again before you return. ` : "Fix exactly that first. "}${first}`
            : `LOOK FIRST, before you create or write anything: is everything this item builds on in ${base(s.item)} (the energy before its forces, the interface before its backends)? When something is missing that another item has to bring, stop there: no worktree, no branch, no code. Return status=blocked with waits_for naming that item, and leave branch out. This costs the item no attempt. What belongs to this item is no prerequisite. Else: IMPLEMENT ${s.item.slug} (${s.item.kind}), the CPU path with its tests and its documentation, on a new branch ${branchPrefix}${s.item.slug} from ${base(s.item)}. Create it in a worktree of its own: git worktree add -b ${branchPrefix}${s.item.slug} ${treeOf(s.item)} ${base(s.item)}. `) +
          (s.item.decision ? `DECISION: ${s.item.decision}. ` : "") +
          scopeOf(s.item) +
          `${s.research.plan ? `The plan below was made before other items were merged: check it against the files as they are now. Algorithm: ${s.research.algorithm}. Oracle sources: ${s.research.oracle_files}. Plan: ${s.research.plan}. Make it fast from the start: ${s.research.optimizations ?? "follow the oracle's layout"}. ` : "There is no plan: what to change is clear from the item, so begin at its files. Where that turns out wrong, ask. "}${s.research.lead ? `THE LEAD ORDERS: ${s.research.lead} ` : ""}` +
          (["perf", "refactor"].includes(s.item.kind) ? "" : "MEND THE MISTAKE, NOT THE ONE PLACE: the item names where it was seen. Look for the same mistake in the functions you change and mend it there too, with a test each; where it is made elsewhere, name the place in your summary and leave it. ") +
          `Write or update the spec first if the rules ask for one. Implement, add the unit tests for exactly this change, ${["perf", "refactor"].includes(s.item.kind) ? "keep results bit-for-bit or within the existing tolerance, " : `add the oracle pin (${s.research!.pin_command ?? "offline"}) and its regression case, `}` +
          "structure the code so the other backends plug in behind the same interface, build only the targets you touched (WORK IN LARGE STEPS), and commit on the branch. " +
          (s.item.kind === "refactor" || plain(s)
            ? ""
            : `TIME IT EARLY: as soon as the first version gives right numbers, before the remaining tests and the documentation, time the CPU path and ${oracle} once on the item's benchmark (${short(s) ? `one run of each program. Time ${oracle} once per case and keep that time: while you work on the code only your own path is timed again. Where the item needs a benchmark that is not there yet, now is when its size is found (SIZE in BENCHMARK), and you write it into the project's entry with the check of its result. The whole benchmark is timed by Verify, not here` : "or a smaller case of the same kind; a few minutes at most, no repeats"}). Where it is clearly slower than it must be, change the algorithm or the data layout now, while little depends on it; ${short(s) ? `no later step works on the speed, so do not return before it is ${oracleSpeedup("cpu")}x as fast as ${oracle} or better, unless you can say what makes that impossible` : "small shortfalls are left to Optimize"}. `) +
          "status=green only if that scoped build succeeded (speed does not decide status here); put the exact build command in build_command. Say in docs what you wrote for users, or why nothing was needed. " +
          (short(s)
            ? `BEFORE YOU RETURN read your whole diff once as its reviewer will: write down for yourself the rules the project has for each kind of file in it (code, tests, benchmarks, documentation), and go through the diff and the code it runs once for each rule. Mend what breaks one, wherever it does, every text of the repository that this change makes untrue, and every new test or benchmark that would also pass with the thing it checks left out or wrong. ${othersFaults(s.item.slug)}Report in test_commands the exact commands of the tests you ran at the final head. `
            : "") +
          (plain(s) ? "" : "If you timed the benchmark at the final head, report those times in backends and t_oracle_s: they are not taken again before Verify. ") +
          "Return worktree_path, branch and head_sha." +
          clusterNote(s.item.slug, "build", "cpu"),
        { label: `impl-${s.item.slug}`, phase: "Implement", schema: schemas.stage, worktree: !cont?.worktree },
        // It stopped for something that is there now.
        ({ status, branch: its, waits_for = [] }) => status !== "blocked" || Boolean(its) || waits_for.length === 0 || (s.item.decision === undefined && missing(waits_for).length > 0),
      );
      return { ...s, impl, tuned: s.retry?.tuned, author: worker(keyOf(s, `impl-${s.item.slug}`)) };
    },
    unlessTuned(async (s) => {
      let work: Work = { ...s, repairs: 0, suggestions: [] };
      if (!green(work.impl) || !work.impl!.worktree_path) return { ...work, ports: [] };
      const extraBackends = work.required.filter((n) => n !== "cpu");
      // Fail fast on broken CPU code before spending expensive GPU Port jobs.
      if (extraBackends.length > 0 && check !== undefined) {
        const behindCpu = ["port", "review", "simplify", "optimize", "verify"].some((step) =>
          step === "port"
            ? extraBackends.some((name) => begun(stepKey(work.item.slug, work.retry, `port-${work.item.slug}-${name}`)))
            : begun(stepKey(work.item.slug, work.retry, `${step}-${work.item.slug}`)),
        );
        if (!behindCpu) {
          const passed = await quick(work, "-cpu");
          work = passed.work;
          if (passed.stop) return { ...work, ports: [] };
        }
      }
      const ports: NonNullable<Work["ports"]> = [];
      for (const name of extraBackends) {
        const spec = usable.find((b) => b.name === name);
        const p = await run<Stage>(
          work,
          law +
            given(work.item) +
            `PORT ${work.item.slug} to ${name} in worktree ${work.impl!.worktree_path} (branch ${work.impl!.branch}); cd there for every command. ` +
            `Design: ${work.research!.backend_design ?? "follow the CPU path's interface"}. Build: ${spec?.build ?? "the project's " + name + " configuration"}. ` +
            `Implement the ${name} path behind the CPU path's interface, with a test that compares it with the CPU path on the same input. Do not just transliterate the CPU loops: design for the device (an algorithm of its own is allowed)${gpuMinSpeedup > 0 ? `, aiming at ${gpuMinSpeedup}x faster than the CPU path` : ""}; the CPU path's results are the reference. Time it once as soon as its first version gives right numbers, in the same job as its test, and where it loses clearly change the design now, not later. ` +
            (spec && where(spec) === "local"
              ? `Build it and run that test on the ${name} device. `
              : spec && where(spec) === "remote"
                ? localOn
                  ? `No ${name} device here: compile locally if the toolchain allows, then build and run that test as a Tack compute job (REMOTE COMPUTE).${remoteNote}${clusterNote(work.item.slug, "port", name)} `
                  : `Build it and run that test as a Tack compute job (REMOTE COMPUTE), never on this host.${remoteNote}${clusterNote(work.item.slug, "port", name)} `
                : `No ${name} device anywhere: build it (compile and link must pass) and say the test is untested on device. `) +
            `Say in the documentation of this feature that it runs on ${name}, with its limits there. ` +
            "Commit on the branch. status=green only if it built" +
            (spec && where(spec) !== "build-only" ? " and its test passed" : "") +
            "; being slower than the CPU path is not a failure here (Optimize closes that gap). Report the timings at the final head in backends, and the head in head_sha: they are not taken again before Verify.",
          { label: `port-${work.item.slug}-${name}`, phase: "Port", schema: schemas.stage },
        );
        ports.push({ backend: name, result: p });
        if (!green(p)) break;
      }
      return { ...work, ports };
    }),
    unlessTuned(async (s) => {
      const work: Work = { ...s, repairs: s.repairs ?? 0, suggestions: s.suggestions ?? [] };
      // Carried on behind this check, the worktree holds what a later step was doing.
      const behind = ["review", "simplify", "optimize", "verify"].some((step) => begun(stepKey(s.item.slug, s.retry, `${step}-${s.item.slug}`)));
      return over(s) || behind ? work : (await quick(work)).work;
    }),
    // A second pair of eyes, before anything is made fast or verified: it may still change how the item is built.
    unlessTuned(async (s) => {
      if (over(s)) return s;
      if (short(s)) {
        const work = await bothChecked(s);
        const now = work.suggestions!.filter((x) => x.when === "now").map((x) => ({ ...x, not_taken: work.mended === undefined ? "nothing had to be repaired, so the branch stayed as it was" : `offered with the repair, whose author says: ${work.mended}` }));
        return { ...work, followUps: [...(work.faults ?? []), ...work.suggestions!.filter((x) => x.when === "later"), ...now] };
      }
      if (!reviewOn) return s;
      const review = await reviewed(s);
      const { open, elsewhere, faults } = sift(s, "review", review.problems);
      const rule = await ruled({ ...s, faults, suggestions: review.suggestions.slice(0, 6), checked: review.head_sha ?? s.impl!.head_sha, reviewed: review.summary }, "review", open, elsewhere);
      return { ...rule.work, carried: rule.open };
    }),
    unlessShort(unlessTuned(async (s) => {
      if (over(s)) return s;
      const design = s.suggestions!.filter((x) => x.area === "architecture" && x.when === "now");
      const found = s.carried ?? [];
      // Zero-mutation pre-check: if target branch already conflicts with this branch, resolve it here BEFORE expensive Optimize/Verify.
      const driftConflicts = s.impl?.branch ? await wouldConflict?.(s.impl.branch).catch(() => undefined) : undefined;
      if (driftConflicts && driftConflicts.length > 0) log(`${s.item.slug}: branch already conflicts with ${branch} in ${driftConflicts.join(", ")}: resolving in Simplify before Optimize/Verify`);
      // Timed already on the way here: only what this step changes is timed again. Verify times the finished branch by itself.
      const timed = [s.impl!, ...(s.ports ?? []).flatMap(({ result }) => (result ? [result] : []))]
        .map(({ head_sha, backends = [], t_oracle_s, oracle_threads }) => ({ head_sha, backends: backends.filter((one) => one.ran && one.t_s), t_oracle_s, oracle_threads }))
        .filter((one) => one.head_sha && (one.backends.length > 0 || one.t_oracle_s));
      const simp = await run<Simplify>(
        s,
        law +
          given(s.item) +
          `SIMPLIFY ${s.item.slug} in worktree ${s.impl!.worktree_path}: only the diff of ${s.impl!.branch} against ${branch}. ` +
          (driftConflicts && driftConflicts.length > 0 ? `MERGE DRIFT: ${s.impl!.branch} already conflicts with ${branch} in ${driftConflicts.join(", ")}. Run \`git merge ${branch}\` in this worktree first, resolve the conflicts cleanly and commit, before running tests and timings. ` : "") +
          (found.length ? `First repair. ${asked(found)} ${s.guidance ? `THE LEAD SAYS: ${s.guidance} ` : ""}Reproduce each, find its cause and fix it in the product code, or in the text where the text is wrong; never loosen a test, tolerance, pin or benchmark. ` : "") +
          "Remove duplication across backends (shared host code, one interface), pass-through wrappers, dead parameters, debug output and leftover profiling hooks; keep behaviour. " +
          (design.length
            ? `An independent review made these suggestions for this branch: ${JSON.stringify(design)}. Apply each one that is right and stays inside this diff; report every one in review with taken and why (what is wrong with it, or why it is larger than this branch). Where one changes what a user sees, its documentation goes with it. `
            : "") +
          `If you changed code, build and run ${testsOf(s)}, and commit; report those commands in test_commands. If you changed none, run nothing and report them all the same.${remoteNote}${clusterNote(s.item.slug, "test")} status=green only if what you ran passes; slow timings never make it red. ` +
          (timed.length > 0
            ? `Timed already, each at the commit in head_sha: ${JSON.stringify(timed)}. Look at git diff of that commit against the head: a time still holds when no code that the benchmark runs on that backend changed since; report it as it is and do not take it again. Then time only what is missing or no longer holds. `
            : "") +
          `${timed.length > 0 ? "To time" : "Last, time"} the benchmark on every backend that runs and ${oracle}: same threads and input, as often as TIMING says. Report backends (t_s each) and t_oracle_s, or in no_oracle_time why ${oracle} cannot run it at all. Optimize starts from these numbers. Report the branch head in head_sha.`,
        { label: `simplify-${s.item.slug}`, phase: "Simplify", schema: schemas.simplify },
      );
      // What the branch did not take goes to the ledger with the reason; the ledger step drops what the reason refutes.
      const answers = simp?.review ?? [];
      const left = design.filter((x) => answers.find((one) => one.title === x.title)?.taken !== true).map((x) => ({ ...x, not_taken: answers.find((one) => one.title === x.title)?.why ?? "not answered" }));
      const wrong = found.filter(inCode);
      let work: Work = { ...s, simplify: simp, left, author: worker(keyOf(s, `simplify-${s.item.slug}`)) ?? s.author, ...(wrong.length > 0 && { repairs: s.repairs! + 1, tried: counted(s, wrong.map((problem) => problem.title)) }) };
      if (over(work)) return work;
      // Wrong code is looked at again at once, by somebody else; a corrected text waits for the verification.
      const words = found.filter((problem) => !inCode(problem));
      let open = wrong;
      for (let turn = 0; open.length > 0; turn += 1) {
        const again = await rechecked(work, turn > 0 ? `-${turn + 1}` : "", open, undefined, false, { finder: worker(keyOf(s, `review-${s.item.slug}`)), by: "rein" });
        if (again.status === "blocked" || (again.status !== "green" && blocking(again.problems).open.length === 0)) return { ...work, fault: `recheck: ${again.summary}` };
        const result = sift(work, "recheck", again.problems);
        const rule = await ruled({ ...work, faults: result.faults, checked: again.head_sha ?? work.checked }, `recheck-review${turn > 0 ? `-${turn + 1}` : ""}`, result.open);
        work = rule.work;
        if (rule.stop) return work;
        words.push(...rule.open.filter((problem) => !inCode(problem) && !words.some(({ title }) => title === problem.title)));
        open = rule.open.filter(inCode);
        if (open.length === 0) break;
        const fixed = await mended(work, open, "Review", turn);
        work = fixed.work;
        if (fixed.stop) return work;
      }
      return { ...work, carried: words };
    })),
    unlessShort(async (s) => {
      if (over(s)) return { ...s, rounds: [] };
      const rounds: NonNullable<Work["rounds"]> = [];
      const ideas = s.suggestions!.filter((x) => x.area === "performance" && x.when === "now");
      let misses = 0;
      let waits: string[] | undefined;
      let answered = false;
      let cpuT = byName(s.simplify!.backends, "cpu")?.t_s;
      let tOracle = gates.unlike(s.simplify!) === undefined ? s.simplify!.t_oracle_s : undefined;
      const gpuT: Record<string, number> = Object.fromEntries(
        s.required
          .filter((n) => n !== "cpu")
          .flatMap((n) => {
            const r = byName(s.simplify!.backends, n);
            return r?.ran === true && r.t_s ? [[n, r.t_s]] : [];
          }),
      );
      // Below the speed gate (CPU vs oracle, or a GPU losing to CPU) the item keeps optimizing, up to max_optimize_rounds.
      const cpuBehind = () => againstOracle(s.item) && Boolean(cpuT && tOracle && tOracle / cpuT < oracleSpeedup("cpu"));
      const gpuOracle = (n: string): number | undefined => (againstOracle(s.item) && tOracle ? tOracle / gpuT[n]! : undefined);
      const gpuBehind = () => (!cpuT ? [] : Object.entries(gpuT).filter(([n, t]) => cpuT! / t < gpuMinSpeedup || (gpuOracle(n) ?? Infinity) < oracleSpeedup(n)));
      const behind = () => cpuBehind() || gpuBehind().length > 0;
      // Each speed suggestion of the review gets a round of its own, within max_optimize_rounds. Beyond those, a branch known to be fast enough is left as it is; optimize_rounds is for one nobody can hold to a speed.
      const known = againstOracle(s.item) && Boolean(cpuT && tOracle);
      const before = s.tuned ?? 0;
      const most = maxOptimizeRounds - before;
      const planned = Math.min(Math.max(known ? 0 : optimizeRounds, ideas.length), most);
      // The last attempt missed the gate by its own times, or it was decided how to go on.
      const tune = s.retry?.tune === undefined ? "" : `This branch is verified and only its speed is worked on. The last attempt stopped at: ${s.retry.why}. Tuning step by step did not reach it, so look for what makes it slow as a whole: compare the hot part with what ${oracle} does there, and replace the algorithm, the data layout or the batching where that is it. ${s.retry.why.includes(DECIDED) ? "Follow what was DECIDED. " : ""}`;
      for (let round = 1; s.item.kind !== "tooling" && (round <= planned || (behind() && round <= most)) && !low(); round += 1) {
        const target =
          (cpuBehind()
            ? `SPEED TARGET: the CPU path must run at least ${oracleSpeedup("cpu")}x faster than ${oracle}; it is now ${pace(tOracle! / cpuT!, oracle)}. Work on the CPU path until it is. `
            : "") +
          gpuBehind()
            .map(
              ([n, t]) =>
                `SPEED TARGET: the ${n} path must run at least ${gpuMinSpeedup}x faster than the CPU path${gpuOracle(n) ? ` and ${oracleSpeedup(n)}x faster than ${oracle}` : ""}; it is now ${pace(cpuT! / t, "cpu")}${gpuOracle(n) ? ` and ${pace(gpuOracle(n)!, oracle)}` : ""}. Work on the ${n} path until it is. `,
            )
            .join("");
        const optLabel = `optimize-${s.item.slug}-${round}`;
        await prepareStep?.(stepKey(s.item.slug, s.retry, optLabel), s.impl!.worktree_path);
        const o: Optimize | null = await run<Optimize>(
          s,
          law +
            given(s.item) +
            `OPTIMIZE ${s.item.slug} round ${round} in worktree ${s.impl!.worktree_path}; cd there. Backends that run here: ${s.required.filter((n) => runnable.includes(n)).join(", ")}. ${tune}${target}` +
            `Profile the benchmark (${s.item.benchmark ?? "the item's benchmark"}) on the backend where it matters most, find what costs too much, and change all of that in this one round, as one commit, the largest part first (${ideas[round - 1] ? `an independent review suggests this one, check it against the profile first: ${JSON.stringify(ideas[round - 1])}` : `ideas: ${s.research!.optimizations ?? "the oracle's own tricks"}`}). ` +
            `${remoteNote}${clusterNote(s.item.slug, "bench", s.required.find((n) => n !== "cpu") ?? "cpu")} Re-run exactly these commands: ${testsOf(s)}. Time the benchmark before and after on that backend${againstOracle(s.item) ? ` and ${oracle}, all in one job and by turns, on the same threads and input` : ""} (as often as TIMING says); a branch is held to its speed right after this, so the times must be ones another job would repeat. ` +
            `Commit only if the tests pass and accuracy holds; then report committed=true with the commit, t_before_s, t_after_s, threads, backend, accuracy_ok${againstOracle(s.item) ? ", t_oracle_s, oracle_threads" : ""}. If the change does not help, discard it (git checkout -- . and remove new files) and report committed=false. Wipe profiler output you wrote. Earlier rounds: ${JSON.stringify(rounds.map((r) => r.note))}.`,
          { label: optLabel, phase: "Optimize", schema: schemas.optimize },
        );
        answered ||= o !== null;
        const kept = roundKept(o);
        if (kept.revert && o?.commit) {
          await run<unknown>(s, law + `REVERT in worktree ${s.impl!.worktree_path}: git revert --no-edit ${o.commit} (the optimize round did not qualify: ${kept.note}), then rerun ${testsOf(s)}. Return status and summary.`, {
            label: `revert-${s.item.slug}-${round}`,
            phase: "Optimize",
            schema: schemas.simple,
          });
        }
        rounds.push({ round, kept: kept.keep, note: kept.note });
        const tuned = String(o?.backend ?? "").toLowerCase();
        const paired = tuned === "cpu" && o?.t_oracle_s && o.threads && o.threads === o.oracle_threads;
        const now = kept.keep ? o?.t_after_s : paired ? o?.t_before_s : undefined;
        if (paired && now) [cpuT, tOracle] = [now, o.t_oracle_s];
        else if (kept.keep && o?.t_after_s && tuned === "cpu") cpuT = o.t_after_s;
        else if (kept.keep && o?.t_after_s && tuned in gpuT) gpuT[tuned] = o.t_after_s;
        misses = kept.keep ? 0 : misses + 1;
        // Another round would meet the same obstacle.
        if (o?.status === "blocked") {
          waits = o.waits_for;
          break;
        }
        if (misses >= (behind() ? 3 : 2)) break;
      }
      if (s.retry?.tune !== undefined && rounds.length > 0 && !answered) throw new Error("no answer at optimize");
      return { ...s, rounds, tuned: before + rounds.length, waits, untried: ideas.slice(rounds.length) };
    }),
    unlessShort(async (s) => {
      if (over(s)) return s;
      let work: Work;
      if (s.retry?.tune === undefined) work = await checked(s);
      // Nothing changed: there is nothing to check, only times that did not compare may still say something.
      else if (!s.rounds!.some((round) => round.kept)) work = s.speed!.unfair && !low() ? await timedAlike(s, "") : s;
      else work = await checked(s, "", "tuned");
      return { ...work, followUps: [...(work.faults ?? []), ...s.suggestions!.filter((x) => x.when === "later"), ...(s.untried ?? []), ...(s.left ?? [])] };
    }),
  ];

  /**
   * A finished branch did not go into the target branch as it is: its files conflict, or the merged result fails the quick
   * check. One agent settles that in the item's own worktree and says how much of the checking has to be done again.
   */
  const reconcile = async (s: Work, found: string, turn: number, head: string): Promise<Merged | null> => {
    const label = `merge-${s.item.slug}-${turn}`;
    return ask<Merged>(
      law +
        given(s.item) +
        `MERGE ${s.item.slug} (${s.item.kind}): ${s.item.title}. Its branch ${s.impl!.branch} is finished and verified, but does not go into ${branch} as it is: ${found} ` +
        `Work in ${s.impl!.worktree_path ? `its worktree ${s.impl!.worktree_path}` : "its worktree"} (add it again if it is gone); cd there for every command. This step brings the target in: git merge ${branch} into the branch; a merge an earlier agent left unfinished there is continued. ` +
        "Where both sides only added, keep both. Else read what each side changed and why (git log -p of both since they parted), and combine them so that each still does what it did; never drop the other side's change to get rid of a conflict, and never loosen a test, tolerance, pin or benchmark. " +
        `Where the check named above fails in the same way on ${branch} without this branch, change nothing and set elsewhere; any other fault that ${branch} has already goes in the summary and holds nothing up. Then commit the merge, and fix what the merged code needs. ` +
        "Now judge what has to be checked again, and say in why, in one sentence, what makes that enough. rerun=nothing: only documentation, comments, registries or lists were in conflict. rerun=quick: both sides only added code and no existing line changed. " +
        "rerun=affected: an interface, a signature or computing code was touched: run now the tests of everything that uses it, and report them in summary; an interface is never less than this. rerun=all: the computations of two items now work together or on the same data: the item is verified again. After you, Tack runs the project's quick check (except for nothing), and the complete suites on the target branch after the merge. " +
        `status=red when the two contradict each other or a test you ran fails and is not repaired here; say what its author must change. Push nothing.${remoteNote} Report the branch head in head_sha.`,
      { label, phase: "Deliver", schema: schemas.merged, item: s.item.slug },
      stepKey(s.item.slug, s.retry, `${label}-${head.slice(0, 9)}`),
    );
  };

  /** A merge broke the target branch and later ones build on it: one agent repairs just that on top, and it goes in at once. */
  const mend = async (s: Work, found: string, tests: readonly string[], merge: string): Promise<Merged | null> => {
    const label = `mend-${s.item.slug}`;
    return ask<Merged>(
      law +
        given(s.item) +
        `REPAIR ${branch}, which ${s.item.slug} broke (${s.item.kind}: ${s.item.title}). Its merge ${merge.slice(0, 12)} cannot be reverted: later work builds on it. What is wrong: ${found} ${tests.length > 0 ? `Failing: ${JSON.stringify(tests)}. ` : ""}` +
        `${branch} stays red until you are done, so do this and nothing else. Work in ${s.impl!.worktree_path ? `the item's worktree ${s.impl!.worktree_path}` : "the item's worktree"} on its branch ${s.impl!.branch} (add it again if it is gone); cd there for every command. git merge ${branch} into the branch, repair the cause, and commit. ` +
        "Run the failing tests, and those of what you changed, on the backend where they fail; never a complete suite. Never loosen a test, tolerance, pin or benchmark, and never remove a feature. What else you notice goes into summary: it is looked at after the merge. " +
        "rerun=all when code that computes was changed: the item is reviewed and verified again once the repair is in; else rerun=affected. Tack runs the project's quick check, merges this before anything else and runs the complete suites. " +
        `status=red when the failing tests do not pass; say why. Push nothing.${remoteNote} Report the branch head in head_sha.`,
      { label, phase: "Deliver", schema: schemas.merged, item: s.item.slug },
      stepKey(s.item.slug, s.retry, `${label}-${merge.slice(0, 9)}`),
    );
  };

  return { research, write, reconcile, mend, checkAgain: (s: Work, turn: number) => checked({ ...s, carried: [] }, `-m${turn}`) };
}
