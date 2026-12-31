/**
 * The chief of staff: one agent over a run of several areas. In a run of one
 * area nobody has to see across anything: its lead is asked everything, and
 * the report at the end is made here by program. The chief hears of trouble by
 * measures (./signals.ts), looks where the leads cannot see, across the
 * areas, and pulls the levers: which area gets how many places, what goes
 * first, whether new items begin, new items for the code itself (a refactor,
 * a split file, a tool against a finding that recurs), another area with a
 * lead of its own, words to the leads. It decides without asking anybody and
 * reports at set times and at the end. In between it holds no place.
 */
import { chiefChange } from "./chief-change.js";
import { STEP } from "../core/prompt.js";
import { every } from "../pulse.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";
import { type Call, callsOf, profileOf, stepTable } from "../profile.js";
import { type Look, LOOKS, type Signal, signalsOf } from "./signals.js";
import { ALL, describeAdvice, repairsOf, type Wanted } from "./tuning.js";
import type { Answer, Schemas } from "./schemas.js";
import type { Item, Settled, Steering } from "./types.js";

/** A signal that is still there after so many minutes is told again. */
const AGAIN = 60;
/** Items one look may add. */
const MOST_ITEMS = 3;

export type Chief = ReturnType<typeof chief>;

const minutes = (ms: number) => ms / 60_000;

export function chief(run: Run, { take }: Lifecycle) {
  const { state, deps, settings, ground, past, gates, places, journal, office, leads, briefs, pareto, log, phase, fact, begin, busy, chiefTalk, schemas, withLedger, trunk, pool, writing, approving, mergeQueue, reconciling, waits, settled, areaOf, sightings, proposed, regressions, rounds, branch, of, landed, isTooling, held, standing, addArea, wake, tuning } = run;
  const { maxWaves, tooling, chiefEvery } = settings;
  /** Somebody has to see across the areas, or to try changes of Spur itself. */
  const needed = () => settings.fields.length > 1 || settings.chiefChange !== undefined;
  const change = chiefChange(run);
  const used: number[] = [];
  const told = new Map<string, number>();
  let reported = Date.now();
  /** How many of `settled` the reports so far are about; a look without a report leaves the rest to the next one. */
  let covered = 0;
  /** One look at a time: the next one begins with what this one saw. */
  let last: Promise<unknown> = Promise.resolve();
  let greenSince: number | undefined;
  let redSince: number | undefined;

  const ROLE =
    `You are the CHIEF OF STAFF of this run. Workers do the items, reviewers check them, and a lead for each area approves the merges into ${branch}. You see to the whole: that nothing stands still, that places and machines go where they count, and that the leads agree where areas meet. ` +
    "You decide what the goal, the number of agents and the budget leave open, and ask nobody. Overrule a lead only for the sake of the whole, and say why. " +
    "Look into the repository, the ledger and the worktrees as far as a decision rests on it. Change no code, commit nothing, start no job; the only thing you write is ## findings of the ledger. Accuracy, tolerances and tests are not yours to loosen.\n\n";

  // What an earlier part of the run left in force.
  if (past.chief !== undefined) {
    const { upto, shares, first, holdNew, words, decided = [], report = state.report } = past.chief;
    for (const { area, text } of words) leads.tell(area, text);
    covered = past.chief.covered;
    Object.assign(state, { reviewed: upto, shares: new Map(Object.entries(shares)), first, holdNew, decided, report });
  }

  /** What the run looks like now, measured. */
  function look(): Look {
    const now = Date.now();
    used.push(places.size - places.free);
    if (used.length > LOOKS) used.shift();
    const green = mergeQueue.length + reconciling.size;
    greenSince = green === 0 ? undefined : (greenSince ?? now);
    redSince = trunk !== undefined && state.passed === false ? (redSince ?? now) : undefined;
    const files: Record<string, number> = {};
    for (const task of pool) {
      const path = waits.has(task.item.slug) ? run.conflict(task)?.path : undefined;
      if (path !== undefined) files[path] = (files[path] ?? 0) + 1;
    }
    const { done } = callsOf(journal.written());
    const by = <V>(name: (call: Call) => string | undefined, sum: (calls: Call[]) => V) => Object.fromEntries([...Map.groupBy(done, name)].filter(([one]) => one !== undefined).map(([one, calls]) => [one!, sum(calls)]));
    return {
      places: places.size,
      used,
      waiting: pool.length,
      green,
      greenFor: minutes(now - (greenSince ?? now)),
      leads: leads.waiting().map(({ area, matters, since }) => ({ area, matters, forMin: minutes(now - since) })),
      redFor: minutes(now - (redSince ?? now)),
      outcomes: settled.map(({ outcome }) => outcome),
      files,
      areas: settings.areas.map(({ id }) => ({ id, open: held().filter(({ item }) => item.area === id).length, merged: landed().filter((slug) => areaOf.get(slug) === id).length })),
      repairs: by(({ item }) => item, repairsOf),
      read: by(({ step }) => step, (calls) => ({ agents: calls.length, tokens: calls.reduce((sum, { profile }) => sum + (profile?.tokens.input ?? 0), 0) })),
    };
  }

  /** Advice that was tried long enough stays or goes, by the numbers alone; the next report says which. */
  function judged(): void {
    const one = tuning.judge();
    if (one === undefined) return;
    const text = `advice ${one.state === "kept" ? "helped and stays" : "did not clearly help and is withdrawn"}: ${describeAdvice(one)}`;
    log(text);
    state.decided.push(text);
  }

  /** Before the first item is written: how hard its agents are to think and how often they may repair, for this project. Until it has answered, the usual holds. */
  async function open(): Promise<void> {
    if (!needed() || settings.said.effort || past.tuned !== undefined) return;
    phase("Chief");
    const task =
      "OPENING: the census is at work beside you. Look at the project for a few minutes: its size and languages, how its tests show that something is right, what the goal asks for. Then set " +
      "effort, how hard those who write or check code think where the lead does not say it: medium for usual application code, high where a passing test does not show that it is right or speed is asked for, another level for one step only where it needs that; " +
      `and rounds, how often the code of an item may be repaired before it is skipped: now ${tuning.roundsOf(ALL)}, and usually right. `;
    const answer = await chiefTalk.turn<Answer<Schemas["opening"]>>(ground.law + STEP + ROLE + task, () => task, { phase: "Chief", schema: schemas.opening, readOnly: true });
    if (answer !== null) decide(adjust(answer), answer.why);
  }

  /** Its report was written before it could know: what Tack did not take is told with it. */
  function refuse(what: string): void {
    log(`chief: not taken: ${what}`);
    state.decided.push(`not taken by Tack, whatever is said above: ${what}`);
  }

  /** Sets what the chief wants for the agents; what was done. */
  function adjust(wanted: Wanted): string[] {
    const { done, refused } = tuning.set(wanted);
    for (const line of done) log(`chief: ${line}`);
    refused.forEach(refuse);
    return done;
  }

  function decide(done: readonly string[], why = ""): void {
    if (done.length > 0) state.decided.push(`${done.join("; ")}${why && `. Why: ${why}`}`);
  }

  /** Once a minute: whether something is wrong that was not told, or a report is due. */
  function watch(): void {
    if (!needed() || state.paused || state.draining || state.halt !== undefined || state.chiefEditing) return;
    judged();
    const now = Date.now();
    const signals = signalsOf(look());
    for (const key of told.keys()) if (!signals.some((one) => one.key === key)) told.delete(key);
    const fresh = signals.filter(({ key }) => minutes(now - (told.get(key) ?? -Infinity)) >= AGAIN);
    const due = chiefEvery > 0 && minutes(now - reported) >= chiefEvery;
    if ((fresh.length === 0 && !due) || busy.chief) return;
    for (const { key } of fresh) told.set(key, now);
    run.spawn(round(signals, due, false).then(() => undefined));
  }

  /** What went into the target branch although something was held against it: named in every report, whatever the chief says. */
  const against = (batch: readonly Settled[]) => of("merged", batch).flatMap(({ slug, note }) => (note.decision === undefined ? [] : [`${slug}: ${note.why}; merged all the same: ${note.decision}`]));

  function tell(text: string): void {
    state.report = { at: new Date().toISOString(), text };
    fact({ fact: "report", text });
    log(`REPORT: ${text}`);
  }

  /** One look at the whole run; `report`: it also tells the person how things stand. */
  async function round(signals: readonly Signal[], report: boolean, final = report): Promise<Item | undefined> {
    if (!needed()) {
      if (final && settled.length > state.reviewed) summary();
      return undefined;
    }
    // Closing may run during the edit: this look is left to the next round, which would else wait under the ledger.
    if (state.chiefEditing) return undefined;
    const turn = busy.chief ? last.then(() => once(signals, report, final)) : once(signals, report, final);
    last = turn.catch(() => undefined);
    return turn;
  }

  /** The report of a run without a chief: what became of every item, and what its lead said of it. */
  function summary(): void {
    const ended = [...new Map(settled.map((entry) => [entry.slug, entry])).values()];
    const lines = (outcome: Settled["outcome"], said: string) => of(outcome, ended).map(({ slug, note, review }) => `- ${said} ${slug}: ${outcome === "merged" ? (review ?? note.speed ?? "") : note.why}`);
    state.reviewed = settled.length;
    tell([...lines("merged", "merged"), ...lines("blocked", "given up"), ...lines("handed_over", "not merged"), ...lines("in_progress", "unfinished"), ...against(ended).map((line) => `- held against ${line}`)].join("\n") || "Nothing was finished.");
  }

  /** What a look tells the chief. */
  function situation(turn: number, signals: readonly Signal[], batch: readonly Settled[], report: boolean, final: boolean): string {
    const resources = pareto.summary();
    const numbers = deps.measures?.();
    return (
      `${signals.length > 0 ? `SIGNALS, measured by Tack: ${signals.map(({ text }) => text).join("; ")}. A signal is a symptom: find its cause before you act.\n` : ""}` +
      `${numbers ? `NUMBERS: ${numbers}\n` : ""}${resources ? `RESOURCES: ${resources}\n` : ""}` +
      `WHERE THE TIME AND THE TOKENS WENT so far, by step (min, model and tools are minutes of the agents):\n${stepTable(profileOf(journal.written()))}\n` +
      `SET for the agents: ${tuning.now()}.\n` +
      `ADVICE to the agents of a step so far: ${tuning.lines().map((line) => `\n  - ${line}`).join("") || "none"}\n` +
      `AREAS and their items now:\n${settings.fields.map(({ id, name }) => `${id} (${name}), share ${state.shares.get(id) ?? 1}:\n${standing(id).map((line) => `  - ${line}`).join("\n") || "  - nothing"}`).join("\n")}\n` +
      `LEVERS in force: ${state.holdNew ? "no new item begins; " : ""}first: ${state.first.join(", ") || "none"}.\n` +
      `${state.decided.length > 0 ? `YOU DECIDED, and no report has told it yet: ${state.decided.join(" | ")}\n` : ""}` +
      `ENDED since you looked last: ${JSON.stringify(batch.map(({ note, ...entry }) => ({ ...entry, why: note.why })))}\n\n` +
      office.findings(turn, proposed) +
      "LEVERS, only where they change something; all empty when things go well. shares: places among the areas. first: slugs that go before others. hold_new: only what was begun goes on. items: at most three that make the coming work cheaper (a refactor, a file to split, a library in modules where a small change compiles or tests everything), never a feature. areas: a part of an area gets a lead of its own, about ten agents each. " +
      "words: to a lead, heard at its next turn. effort: medium for usual code, high where a passing test does not show that it is right, xhigh for a single step. rounds: more for an item that is nearly right and that others wait for, fewer where repairs do not help. " +
      "advice: to every agent of one step from now on, how to work (what to read first or leave unread, what to look for at once), for a cause you found in what several of them did; say in why what you expect. Never what counts as a problem, what may pass or be left out, nor anything about acceptance, tolerances, speeds, permissions or budget. One is on trial at a time; Tack compares the measure you name and withdraws it when that is not clearly lower. " +
      (change
        ? `SPUR ITSELF: ${change.status()}. ${final ? "Final report only." : "If Spur itself causes a measured cost, name one change with step, measure, reason and expected effect. No concurrent advice. Only in a separate editing turn may you implement it yourself."} ` +
          "This is a steering turn in the project. No code edits here. "
        : "What would have to change in Tack itself goes in your report as a proposal. ") +
      (report
        ? "REPORT: for the person who started this run and reads nothing else, in the language of the goal: what was merged and what that means for the goal, what limits the run, what you decided and why, what comes next. At most fifteen lines, plain words, no slugs without their meaning. "
        : "No report is due. ")
    );
  }

  async function once(signals: readonly Signal[], report: boolean, final: boolean): Promise<Item | undefined> {
    const turn = begin("chief");
    if (change) await change.initialized();
    judged();
    const upto = settled.length;
    if (signals.length > 0) log(`to the chief: ${signals.map(({ text }) => text).join("; ")}`);
    try {
      const now = situation(turn, signals, settled.slice(state.reviewed, upto), report, final);
      phase("Chief");
      const before = state.report ? `YOUR LAST REPORT, or that of the chief before you: ${state.report.text}\n\n` : "";
      const answer = await withLedger(() => chiefTalk.turn<Steering>(ground.law + STEP + ROLE + before + now, () => now, { phase: "Chief", schema: schemas.steering }));
      if (answer === null) return undefined;
      state.reviewed = upto;
      const durable = steer(answer);
      if (!final && answer.change) change?.propose(answer.change);
      if (report || answer.report) {
        const overruled = against(settled.slice(covered, upto));
        const decided = state.decided.map((line) => `\n- ${line}`).join("");
        covered = upto;
        state.decided = [];
        reported = Date.now();
        tell([answer.report || answer.summary, decided && `Decided since the last report: ${decided}`, overruled.length > 0 && `Merged although something was held against it: ${overruled.join("; ")}`].filter(Boolean).join("\n"));
      }
      journal.write({ e: "chief", upto, covered, shares: Object.fromEntries(state.shares), first: state.first, holdNew: state.holdNew, words: leads.unheard(), decided: state.decided, ...(state.report && { report: state.report }) });
      return durable;
    } finally {
      busy.chief = false;
      wake();
    }
  }

  /** Pulls the levers; returns the one durable fix against what recurs, where there is a new one. */
  function steer({ areas = [], shares = [], first, hold_new, words = [], drop_advice = [], effort, rounds: repairs, advice, items = [], briefs: written, findings, regressions: worse = [], proposal, why }: Steering): Item | undefined {
    const done: string[] = [];
    const did = (what: string) => {
      log(`chief: ${what}`);
      done.push(what);
    };
    const isHeld = (slug: string) => held().some(({ item }) => item.slug === slug);
    const known = new Set(settings.fields.map(({ id }) => id));
    for (const { id, name, from, items: its } of areas) {
      if (!/^[\w.-]+$/.test(id) || known.has(id) || !known.has(from)) continue;
      const slugs = its.filter(isHeld);
      addArea({ id, name, from, slugs });
      known.add(id);
      did(`${id} (${name}) has a lead of its own now, with ${slugs.join(", ") || "no item yet"}`);
    }
    if (shares.length > 0) {
      state.shares = new Map(shares.filter(({ area, share }) => known.has(area) && share > 0).map(({ area, share }) => [area, Math.min(share, 10)]));
      did(`places among the areas: ${[...state.shares].map(([area, share]) => `${area} ${share}`).join(", ")}`);
    }
    if (first !== undefined) {
      state.first = first.filter(isHeld);
      if (state.first.length > 0) did(`first ${state.first.join(", ")}`);
    }
    if (hold_new !== undefined && hold_new !== state.holdNew) {
      state.holdNew = hold_new;
      did(hold_new ? "no new item begins until what was begun is through" : "new items begin again");
    }
    for (const { area, text } of words.filter((one) => known.has(one.area))) {
      leads.tell(area, text);
      did(`to the lead of ${area}: ${text}`);
    }
    for (const id of drop_advice) {
      const one = tuning.drop(id);
      if (one !== undefined) did(`advice taken back: ${describeAdvice(one)}`);
    }
    if (effort?.length || repairs?.length) done.push(...adjust({ effort, rounds: repairs }));
    if (advice?.text) {
      const one = tuning.put(advice);
      if (typeof one === "string") refuse(`advice to ${advice.step}: ${one}`);
      else did(`advice ${describeAdvice(one)}`);
    }
    // Winding down, nothing new begins: what it wants is in its report and, as findings, in the ledger.
    const open = state.dry === undefined && rounds.census < maxWaves;
    const queue = (item: Item) => take({ item, round: rounds.census, touches: [], rewrites: [] }, true);
    for (const item of items.slice(0, MOST_ITEMS)) {
      if (!open || run.taken.has(item.slug)) continue;
      queue(item);
      did(`${item.slug} (${item.kind}) queued: ${item.title}`);
    }
    for (const line of briefs.put(written)) log(line);
    for (const { key, count } of findings) sightings[key] = Math.max((sightings[key] ?? 0) + 1, count);
    regressions.push(...worse);
    // One tooling item at a time, beside the work the goal asks for.
    const free = tooling && ![...pool, ...writing.values(), ...approving.values()].some(isTooling);
    const durable = free ? gates.durableItem(proposal, sightings, [...proposed, ...landed()]) : undefined;
    if (durable !== undefined) {
      proposed.push(durable.slug);
      if (open) queue(durable);
      did(`${durable.shared_cause} recurs, ${durable.slug} ${open ? "queued" : "proposed"}`);
    }
    decide(done, why);
    return durable;
  }

  return { open, round, watch, change, mind: () => every(1, async () => watch()) };
}
