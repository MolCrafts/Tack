/**
 * The chief of staff: one agent over the whole run. It hears of trouble by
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
import type { Item, Settled, Steering } from "./types.js";

/** A signal that is still there after so many minutes is told again. */
const AGAIN = 60;
/** Items one look may add. */
const MOST_ITEMS = 3;

export type Chief = ReturnType<typeof chief>;

const minutes = (ms: number) => ms / 60_000;

export function chief(run: Run, { take }: Lifecycle) {
  const { state, deps, settings, ground, past, gates, places, journal, office, leads, briefs, pareto, log, phase, fact, begin, busy, chiefTalk, schemas, withLedger, trunk, pool, ready, researching, writing, approving, mergeQueue, reconciling, parked, waits, settled, areaOf, sightings, proposed, regressions, rounds, branch, of, landed, isTooling, held, standing, addArea, wake, tuning } = run;
  const { maxWaves, tooling, chiefEvery } = settings;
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

  /** What the run looks like now, measured. */
  function look(): Look {
    const now = Date.now();
    used.push(places.size - places.free);
    if (used.length > LOOKS) used.shift();
    const green = mergeQueue.length + reconciling.size;
    greenSince = green === 0 ? undefined : (greenSince ?? now);
    redSince = trunk !== undefined && state.passed === false ? (redSince ?? now) : undefined;
    const files: Record<string, number> = {};
    for (const task of ready) {
      const path = waits.has(task.item.slug) ? run.conflict(task)?.path : undefined;
      if (path !== undefined) files[path] = (files[path] ?? 0) + 1;
    }
    const { done } = callsOf(journal.written());
    const by = (of: (call: Call) => string | undefined) => [...Map.groupBy(done, of)].flatMap(([name, calls]) => (name === undefined ? [] : [[name, calls] as const]));
    return {
      now,
      places: places.size,
      used: [...used],
      waiting: pool.length + ready.length,
      green,
      greenFor: greenSince === undefined ? 0 : minutes(now - greenSince),
      leads: leads.waiting().map(({ area, matters, since }) => ({ area, matters, forMin: minutes(now - since) })),
      ...(redSince !== undefined && { redFor: minutes(now - redSince) }),
      outcomes: settled.map(({ outcome }) => outcome),
      files,
      areas: settings.areas.map(({ id }) => ({ id, open: held().filter(({ item }) => item.area === id).length, merged: landed().filter((slug) => areaOf.get(slug) === id).length })),
      repairs: Object.fromEntries(by(({ item }) => item).map(([slug, calls]) => [slug, repairsOf(calls)])),
      read: Object.fromEntries(by(({ step }) => step).map(([step, calls]) => [step, { agents: calls.length, tokens: calls.reduce((sum, { profile }) => sum + (profile?.tokens.input ?? 0), 0) }])),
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
    if (settings.said.effort || past.tuned !== undefined) return;
    phase("Chief");
    const task =
      "OPENING: the run begins, and the census is at work beside you. Look at the project for a few minutes, no longer: its size and languages, how its tests show that something is right, how long they take, and what the goal asks for. Then set two things. " +
      "effort, how hard every agent that writes or checks code thinks: it is paid in time and tokens by each of them. medium for a project of usual application code (an API, a command line, files, records, a web page), where tests say quickly whether it is right; high where being right is hard to see from a passing test, or speed is asked for: numerical methods, parallel or GPU code, algorithms of its own; xhigh only for a single step that cannot be done otherwise. Name a step only where it needs another level than the rest. " +
      `rounds, how often the code of an item may be repaired after its checks before the item is skipped and the next one is taken: now ${tuning.roundsOf(ALL)}. Leave that unless the project gives a reason. `;
    const answer = await chiefTalk.turn<Wanted & { why?: string }>(ground.law + STEP + ROLE + task, () => task, { phase: "Chief", schema: schemas.opening, readOnly: true });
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
    for (const line of refused) refuse(line);
    return done;
  }

  const decide = (done: readonly string[], why: string | undefined): void => {
    if (done.length > 0) state.decided.push(`${done.join("; ")}${why?.trim() ? `. Why: ${why.trim()}` : ""}`);
  };

  /** Once a minute: whether something is wrong that was not told, or a report is due. */
  function watch(): void {
    if (state.paused || state.draining || state.halt !== undefined || state.chiefEditing) return;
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
  const against = (batch: readonly Settled[]) => of("merged", batch).flatMap(({ slug, note }) => (note.decision === undefined ? [] : [`${slug}: ${note.why ?? "something was held against it"}; merged all the same: ${note.decision}`]));

  /** One look at the whole run; `report`: it also tells the person how things stand. */
  function round(signals: readonly Signal[], report: boolean, final = report): Promise<Item | undefined> {
    // Closing may run during the edit. Leave this look for the next
    // round (or the final report), never wait behind it under withLedger.
    if (state.chiefEditing) return Promise.resolve(undefined);
    const turn = busy.chief ? last.then(() => once(signals, report, final)) : once(signals, report, final);
    last = turn.catch(() => undefined);
    return turn;
  }

  async function once(signals: readonly Signal[], report: boolean, final: boolean): Promise<Item | undefined> {
    const look = begin("chief");
    if (change) await change.initialized();
    judged();
    const from = state.reviewed;
    const upto = settled.length;
    const batch = settled.slice(from, upto);
    if (signals.length > 0) log(`to the chief: ${signals.map(({ text }) => text).join("; ")}`);
    try {
      const resources = pareto.summary();
      const lines = settings.fields.map(({ id, name }) => `${id} (${name}), share ${state.shares.get(id) ?? 1}:\n${standing(id).map((line) => `  - ${line}`).join("\n") || "  - nothing"}`);
      const now =
        `${signals.length > 0 ? `SIGNALS, measured by Tack: ${signals.map(({ text }) => text).join("; ")}. Find the cause in what follows and in the repository before you act: a signal is a symptom.\n` : ""}` +
        `${deps.measures?.() ? `NUMBERS: ${deps.measures()}\n` : ""}${resources ? `RESOURCES: ${resources}\n` : ""}` +
        `WHERE THE TIME AND THE TOKENS WENT so far, by step (min, model and tools are minutes of the agents):\n${stepTable(profileOf(journal.written()))}\n` +
        `SET for the agents: ${tuning.now()}.\n` +
        `ADVICE to the agents of a step so far: ${tuning.lines().map((line) => `\n  - ${line}`).join("") || "none"}\n` +
        `AREAS and their items now:\n${lines.join("\n")}\n` +
        `LEVERS in force: ${state.holdNew ? "no new item begins; " : ""}first: ${state.first.join(", ") || "none"}.\n` +
        `${state.decided.length > 0 ? `YOU DECIDED, and no report has told it yet: ${state.decided.join(" | ")}\n` : ""}` +
        `ENDED since you looked last: ${JSON.stringify(batch.map(({ note, ...entry }) => ({ ...entry, why: note.why })))}\n\n` +
        office.findings(look, proposed) +
        "LEVERS, each only where it changes something, all empty when things go well: shares (places among the areas), first (slugs that go before others, and do not wait until another item is done with a function both change), hold_new (true: only what was begun goes on), items (at most three new ones that make the coming work cheaper: a refactor, a file to split, never a feature), areas (a part of an area that gets a lead of its own, when one lead cannot keep up; about ten agents each), words (to a lead: an interface between two areas, a dispute about a criterion, how to use the machines; it hears them at its next turn, so they start nothing by themselves), advice (to every agent of one step that begins from now on: how to work, such as what to read first, what to leave unread, what to look for all at once), effort (how hard the agents of a step, or of all, think: medium for usual application code, high where being right is hard to see from a passing test, xhigh for a single step that cannot be done otherwise; lower it where the work is plain, raise it where repairs show that something was not thought through), rounds (how often the code of an item may be repaired before the item is skipped: raise it for one that is nearly right and that others wait for, lower it where repairs do not help). " +
        "ADVICE needs a cause you found in what the agents did, not only a number: read what several of them did or were sent back for, and say in why what you expect. It is about the way of working only. Never let it say what counts as a problem, what may pass, which check may be left out, or anything about the acceptance, tolerances, speeds, permissions or the budget; a reviewer or verifier that finds less is no gain. One is on trial at a time: Tack compares the measure you name with the agents before it, and withdraws it when that is not clearly lower. " +
        (change
          ? `SPUR ITSELF: ${change.status()}. ${final ? "Final report only." : "If Spur itself causes a measured cost, name one change with step, measure, reason and expected effect. No concurrent advice. Only in a separate editing turn may you implement it yourself."} ` +
            "This is a steering turn in the project. No code edits here. "
          : "What would have to change in Tack's own prompts or steps goes in your report as a proposal, for a person to decide. ") +
        (report
          ? "REPORT: write in report, for the person who started this run and reads nothing else, in the language the goal is written in: what was merged and what it means for the goal, what limits the run now, what you decided and why, what comes next. At most fifteen lines, plain words, no slugs without their meaning. "
          : "Leave report empty: none is due. ");
      phase("Chief");
      const answer = await withLedger(() =>
        chiefTalk.turn<Steering>(
          ground.law + STEP + ROLE + (state.report ? `YOUR LAST REPORT, or that of the chief before you: ${state.report.text}\n\n` : "") + now,
          () => now,
          { phase: "Chief", schema: schemas.steering },
        ),
      );
      if (answer === null) return undefined;
      state.reviewed = upto;
      const durable = steer(answer);
      if (!final && answer.change) change?.propose(answer.change);
      if (report || answer.report?.trim()) {
        const overruled = against(settled.slice(covered, upto));
        const text = [answer.report?.trim() || answer.summary, ...(state.decided.length > 0 ? [`Decided since the last report: ${state.decided.join("\n- ").replace(/^/, "\n- ")}`] : []), ...(overruled.length > 0 ? [`Merged although something was held against it: ${overruled.join("; ")}`] : [])].join("\n");
        covered = upto;
        state.decided = [];
        state.report = { at: new Date().toISOString(), text };
        reported = Date.now();
        fact({ fact: "report", text });
        log(`REPORT: ${text}`);
      }
      journal.write({ e: "chief", upto, covered, shares: Object.fromEntries(state.shares), first: state.first, holdNew: state.holdNew, words: leads.unheard(), ...(state.decided.length > 0 && { decided: state.decided }), ...(state.report && { report: state.report }) });
      return durable;
    } finally {
      busy.chief = false;
      wake();
    }
  }

  /** Pulls the levers; returns the one durable fix against what recurs, where there is a new one. */
  function steer(answer: Steering): Item | undefined {
    const done: string[] = [];
    const did = (what: string) => {
      log(`chief: ${what}`);
      done.push(what);
    };
    const known = new Set(settings.fields.map(({ id }) => id));
    for (const { id, name, from, items } of answer.areas ?? []) {
      if (!/^[\w.-]+$/.test(id) || known.has(id) || !known.has(from)) continue;
      const slugs = items.filter((slug) => held().some(({ item }) => item.slug === slug));
      addArea({ id, name, from, slugs });
      known.add(id);
      did(`${id} (${name}) has a lead of its own now, with ${slugs.join(", ") || "no item yet"}`);
    }
    if (answer.shares !== undefined && answer.shares.length > 0) {
      state.shares = new Map(answer.shares.filter(({ area, share }) => known.has(area) && share > 0).map(({ area, share }) => [area, Math.min(share, 10)]));
      did(`places among the areas: ${[...state.shares].map(([area, share]) => `${area} ${share}`).join(", ")}`);
    }
    if (answer.first !== undefined) {
      state.first = answer.first.filter((slug) => held().some(({ item }) => item.slug === slug));
      if (state.first.length > 0) did(`first ${state.first.join(", ")}`);
    }
    if (answer.hold_new !== undefined && answer.hold_new !== state.holdNew) {
      state.holdNew = answer.hold_new;
      did(`${state.holdNew ? "no new item begins until what was begun is through" : "new items begin again"}`);
    }
    for (const { area, text } of answer.words ?? [])
      if (known.has(area)) {
        leads.tell(area, text);
        did(`to the lead of ${area}: ${text}`);
      }
    for (const id of answer.drop_advice ?? []) {
      const one = tuning.drop(id);
      if (one !== undefined) did(`advice taken back: ${describeAdvice(one)}`);
    }
    if (answer.effort?.length || answer.rounds?.length) done.push(...adjust(answer));
    if (answer.advice?.text.trim()) {
      const one = tuning.put(answer.advice);
      if (typeof one === "string") refuse(`advice to ${answer.advice.step}: ${one}`);
      else did(`advice ${describeAdvice(one)}`);
    }
    // Winding down, nothing new begins: what it wants is in its report and, as findings, in the ledger.
    const open = state.dry === undefined && rounds.census < maxWaves;
    for (const item of (answer.items ?? []).slice(0, MOST_ITEMS)) {
      if (!open || run.taken.has(item.slug)) continue;
      take({ item, round: rounds.census, touches: [], rewrites: [] }, true);
      did(`${item.slug} (${item.kind}) queued: ${item.title}`);
    }
    for (const line of briefs.put(answer.briefs)) log(line);
    for (const finding of answer.findings ?? []) sightings[finding.key] = Math.max((sightings[finding.key] ?? 0) + 1, finding.count ?? 1);
    regressions.push(...(answer.regressions ?? []));
    const next = gates.durableItem(answer, sightings, [...proposed, ...landed()]);
    // One tooling item at a time, beside the work the goal asks for.
    const durable = next !== undefined && tooling && ![...pool, ...ready, ...researching.values(), ...writing.values(), ...approving.values()].some(isTooling) ? next : undefined;
    if (durable !== undefined) {
      proposed.push(durable.slug);
      if (open) take({ item: durable, round: rounds.census, touches: [], rewrites: [] }, true);
      did(`${durable.shared_cause} recurs, ${durable.slug} ${open ? "queued" : "proposed"}`);
    }
    decide(done, answer.why);
    return durable;
  }

  const ROLE =
    `You are the CHIEF OF STAFF of this run. Workers do the work, each area has a lead who gives it out, checks it and approves the merges into ${branch}; you see to it that the whole goes well: that nothing stands still, that places and machines go where they count, that the leads agree where areas meet, and that the code itself does not get in the way. ` +
    "You decide everything the goal, the number of agents and the budget leave open, and ask nobody: the person who started the run hears of it in your reports. The leads know their items better than you; overrule one only for the sake of the whole, and say why. " +
    "Look into the repository, the ledger and the worktrees as far as a decision rests on it. You change no code, commit nothing, move no branch and start no job; the only file you write is the ledger, and there only ## findings. PROJECT LAW stands: accuracy, tolerances and tests are not yours to loosen.\n\n";

  // What an earlier part of the run left in force.
  if (past.chief !== undefined) {
    const { upto, covered: before, shares, first, holdNew, words, decided = [], report } = past.chief;
    for (const { area, text } of words) leads.tell(area, text);
    state.reviewed = Math.min(upto, past.settled.length);
    covered = Math.min(before, state.reviewed);
    state.shares = new Map(Object.entries(shares));
    state.first = first;
    state.holdNew = holdNew;
    state.decided = [...decided];
    if (report !== undefined) state.report = report;
  }

  return { open, round, watch, change, mind: () => every(1, () => Promise.resolve(watch())) };
}
