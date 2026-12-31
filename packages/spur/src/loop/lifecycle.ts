/**
 * One item on its way: taken, researched, written and judged; then the merge
 * queue, another attempt on its kept branch, or blocked. Nothing
 * else says how an attempt ended. No person is asked anything: what an item
 * cannot settle by itself is decided by an agent that had no part in it.
 */
import type { Worker } from "../core/engine.js";
import { firstLine } from "./calls.js";
import { FatalRunError } from "./errors.js";
import { green } from "./gates.js";
import { stepKey } from "./journal.js";
import { type Parked, type Run, SILENT_ATTEMPTS, stateOf } from "./run.js";
import { DECIDED, decided, type Decision, type Done, type Item, type Message, type Outcome, OWNER, type Retry, type Settled, type Stage, type Task, type Verify, type Work } from "./types.js";

export type Lifecycle = ReturnType<typeof lifecycle>;

export function lifecycle(run: Run) {
  const { state, settings, usableNames, branch, verifyFp, gates, calls, leads, chiefTalk, office, journal, repository, signal, log, item, pool, ready, researching, writing, approving, mergeQueue, parked, deciding, depsGraph, claims, settled, areaOf, taken, rounds, tell, told, isSplit, resting, there, wake, spawn, demand, knownRed, tuning } = run;
  const { agents, cpuFirst, newItems, maxItemAttempts, maxOptimizeRounds, deliver } = settings;

  /**
   * Register prerequisite slugs in the dynamic dependency graph, check for cycles,
   * persist to journal & facts, and sync updated `after` details to external tracker cards.
   */
  function linkDeps(task: Task, prereqs: readonly string[], options: { syncCard?: boolean; note?: string } = {}): { unresolved: string[]; cycles: string[] } {
    const { slug } = task.item;
    const { added, cycles } = depsGraph.add(slug, prereqs);
    const all = depsGraph.prereqs(slug);
    if (added.length > 0) {
      task.item = { ...task.item, after: all };
      if (task.work !== undefined) task.work = { ...task.work, item: task.item };
      journal.write({ e: "deps", slug, after: all });
      tell(slug, { after: all });
      log(`${slug}: dependencies recorded in graph → ${all.join(", ")}`);
    }
    if (cycles.length > 0) log(`${slug}: dependency cycle rejected (${cycles.join(", ")})`);
    if (options.syncCard && all.length > 0 && (added.length > 0 || options.note !== undefined)) {
      demand.syncDeps(task.item, options.note);
    }
    return { unresolved: depsGraph.unresolved(slug, there()), cycles };
  }

  function take(task: Task, first = false): void {
    const { slug, area, after = [], ...rest } = task.item;
    const others = (task.item.backends ?? usableNames).filter((name) => name !== "cpu");
    // The CPU path is merged by itself, as soon as it is right; the other backends go on from there.
    const next: Item | undefined =
      cpuFirst && newItems && rest.kind === "capability" && !rest.continue_branch && others.length > 0 && (rest.backends ?? usableNames).includes("cpu") && !taken.has(`${slug}-${others.join("-")}`)
        ? { ...rest, slug: `${slug}-${others.join("-")}`, ...(area && { area }), kind: "backend", title: `${rest.title}: on ${others.join(" and ")}`, backends: others, closes: [], after: [slug] }
        : undefined;
    const one: Task = next === undefined ? task : { ...task, item: { ...task.item, backends: ["cpu"] } };
    taken.add(slug);
    if (area) areaOf.set(slug, area);
    journal.write({ e: "queued", item: one.item, round: task.round });
    const { unresolved: on, cycles } = after.length > 0 ? linkDeps(one, after) : { unresolved: [], cycles: [] };
    demand.offer(one.item);
    const allDeps = depsGraph.prereqs(slug);
    tell(slug, { ...told(one.item, task.round), state: "queued", ...(allDeps.length > 0 && { after: allDeps }) });
    if (cycles.length > 0) {
      const why = `dependency cycle with ${cycles.join(", ")}`;
      parked.set(slug, { task: one, on: [OWNER], why });
      journal.write({ e: "parked", slug, on: [OWNER], why });
      tell(slug, { state: "parked", note: why, asks: true });
    } else if (on.length > 0) {
      parked.set(slug, { task: one, on });
      journal.write({ e: "parked", slug, on, why: `after ${on.join(", ")}` });
      tell(slug, { state: "parked", note: `after ${on.join(", ")}` });
    } else if (first) pool.unshift(one);
    else pool.push(one);
    if (next !== undefined) take({ ...task, item: next });
  }

  /** An item that was given up is wanted all the same: it goes on from its kept branch, and what waits for it waits on. */
  function revive(one: Item, { note, wave }: Settled): void {
    const { slug } = one;
    const branch = note.branch!;
    const retry: Retry = { branch, why: `it was given up (${note.why ?? "no reason given"}), and a person asks for it all the same`, attempt: (note.attempt ?? Math.max(0, ...settled.filter((entry) => entry.slug === slug).map((entry) => entry.note.attempt ?? 0))) + 1 };
    const item = { ...one, ...(areaOf.has(slug) && { area: areaOf.get(slug)! }) };
    journal.write({ e: "queued", item, round: wave });
    log(`${slug}: taken up again: it was given up before`);
    pool.unshift({ item, round: wave, touches: [], rewrites: [], retry, carried: true });
    finish({ item, round: wave, touches: [], rewrites: [] }, { item, required: [], research: null }, "in_progress", { why: retry.why, branch, attempt: retry.attempt }, retry);
    tell(slug, { state: "queued", note: undefined });
  }

  /** Handle live user directives (`add`, `stop`, `pause`, `unpause`) while a run is going. */
  function receive(message: Message): string {
    if (message.kind === "add") {
      const once = message.items.filter(({ slug }) => !taken.has(slug));
      const again = message.items.filter(({ slug }) => ended(slug)?.note.branch != null);
      const known = message.items.filter((one) => !once.includes(one) && !again.includes(one)).map(({ slug }) => slug);
      for (const one of once) take({ item: one, round: rounds.census, touches: [], rewrites: [] }, true);
      for (const one of again) revive(one, ended(one.slug)!);
      wake();
      return `${message.items.length - known.length} items added${known.length > 0 ? `; the run has already: ${known.join(", ")}` : ""}`;
    }
    if (message.kind === "pause") {
      const mode = message.mode ?? "after_steps";
      state.paused = true;
      state.pauseMode = mode;
      run.fact({ fact: "control", paused: true, pauseMode: mode, ...(state.stopPolicy !== undefined && { stopPolicy: state.stopPolicy }) });
      log(`paused (${mode}): no new steps or dispatches until resumed`);
      wake();
      return `paused (${mode})`;
    }
    if (message.kind === "unpause") {
      if (!state.paused) return "run is not paused";
      state.paused = false;
      delete state.pauseMode;
      state.releasePause();
      run.fact({ fact: "control", paused: false, ...(state.stopPolicy !== undefined && { stopPolicy: state.stopPolicy }) });
      log("resumed from pause");
      wake();
      return "resumed";
    }
    const { policy } = message;
    state.stopPolicy = policy;
    journal.write({ e: "stop_policy", policy });
    if (state.paused) {
      state.paused = false;
      delete state.pauseMode;
      state.releasePause();
    }
    run.fact({ fact: "control", paused: false, stopPolicy: policy });
    if (policy === "after_steps") {
      state.requestAfterSteps?.();
      return "stopping after in-flight steps finish";
    }
    if (policy === "after_items") {
      state.dry = "after_items";
      log("stop policy set to after_items: finishing already-started items, leaving unstarted queued items for resume");
      wake();
      return "stopping after current items finish";
    }
    if (policy === "after_queue") {
      state.dry = "after_queue";
      log("stop policy set to after_queue: draining queued items without starting new waves");
      wake();
      return "stopping after queued items finish";
    }
    log("stop policy set to immediate");
    wake();
    return "stopping immediately";
  }

  /** Ended without a merge: what waits for it would wait for ever. */
  const ended = (slug: string) => {
    const last = settled.findLast((entry) => entry.slug === slug);
    return last !== undefined && ["blocked", "handed_over"].includes(last.outcome) && !there().has(slug) ? last : undefined;
  };
  const decidedOnce = ({ item: { decision }, retry }: Task) => decision !== undefined || retry?.why.includes(DECIDED) === true;
  /** Items set aside that go on only when it is decided how, each once. */
  const undecided = (): string[] => [...parked].flatMap(([slug, { on }]) => (!deciding.has(slug) && on.some((one) => one === OWNER || ended(one) !== undefined) ? [slug] : []));

  /** Has an agent that had no part in the item decide what it waits for. Without an answer it stays set aside, for when the run is carried on. */
  async function decide(slug: string): Promise<void> {
    deciding.add(slug);
    const { task, why, verified } = parked.get(slug)!;
    const { retry } = task;
    const gone = parked.get(slug)!.on.flatMap((one) => ended(one) ?? []).map((entry) => `prerequisite ${entry.slug} ended as ${entry.outcome}${entry.note.why ? ` (${entry.note.why})` : ""}`);
    const question = why ?? (gone.length > 0 ? gone.join("; ") : (retry?.why ?? "how it is to go on"));
    tell(slug, { state: "parked", note: question, asks: true });
    // An attempt that is left, or verified work that was cut off before this was decided.
    const choices: Decision["decision"][] = [...(verified === undefined || ((retry?.attempt ?? 0) < maxItemAttempts && !skipped(verified.work)) ? (["go_on"] as const) : []), ...(verified ? (["accept"] as const) : []), "give_up"];
    const kept = retry?.branch ?? task.item.continue_branch;
    const moved = kept === undefined ? undefined : await repository.changed(kept, branch);
    let tried = 0;
    const ask = (chief?: Worker) => calls.insist(() =>
      office.decide({
        chief: tried++ === 0 ? chief : undefined,
        item: task.item,
        question,
        choices,
        branch: kept,
        ...(moved !== undefined && { moved }),
        worktree: retry?.worktree,
        evidence: verified?.done.evidence ?? [],
        attempts: `Attempts so far: ${retry?.attempt ?? 0} of ${maxItemAttempts}.${retry === undefined || question.startsWith(retry.why) ? "" : ` The last one stopped at: ${retry.why}.`}`,
      }),
    );
    // A fresh decision reader gets exactly the same evidence and choices.
    const answer = await (state.chiefEditing ? ask() : chiefTalk.within(ask));
    const now = parked.get(slug);
    if (now === undefined) return void deciding.delete(slug);
    if (answer === null) return log(`${slug}: nobody decided; it stays set aside: ${question}`);
    deciding.delete(slug);
    const { text } = answer;
    const decision = choices.includes(answer.decision) ? answer.decision : "give_up";
    log(`${slug}: decided, ${decision.replace("_", " ")}: ${text}`);
    state.decided.push(`${slug}: ${decision.replace("_", " ")}: ${text}`);
    tell(slug, { decision: text });
    if (decision === "give_up") {
      parked.delete(slug);
      const work: Work = verified?.work ?? { item: task.item, required: [], research: null, ...(retry && { impl: { status: "blocked", summary: question, branch: retry.branch, worktree_path: retry.worktree } }) };
      return finish(task, work, "blocked", { why: `${question} (given up: ${text})`, branch: retry?.branch ?? task.item.continue_branch ?? null });
    }
    // What ended without a merge is waited for no longer.
    const without = [...new Set([...now.on, ...depsGraph.prereqs(slug)])].filter((one) => ended(one) !== undefined);
    journal.write({ e: "decided", slug, text, ...(without.length > 0 && { without }) });
    if (decision === "accept" && verified !== undefined) {
      parked.delete(slug);
      return approve(verified.task, verified.work, { ...verified.done, decision: text });
    }
    depsGraph.drop(slug, without);
    const item = { ...now.task.item, ...(retry === undefined && { decision: text }), ...(now.task.item.after && { after: now.task.item.after.filter((one) => !without.includes(one)) }) };
    const next = retry && decided(retry, text);
    parked.set(slug, {
      // It was asked for, so it is also done when no census is left.
      task: { ...now.task, item, carried: true, ...(next && { retry: next }), ...(now.task.work && { work: { ...now.task.work, item, ...(next && { retry: next }) } }) },
      on: now.on.filter((one) => one !== OWNER && !without.includes(one)),
    });
    const left = parked.get(slug)!.on;
    // Answered: what it may still wait for is another item.
    tell(slug, { asks: false, ...(left.length > 0 && { note: `after ${left.join(", ")}` }), ...(without.length > 0 && { after: depsGraph.prereqs(slug) }) });
    unpark();
  }

  /** Another run has it: this one leaves it alone, and with it what only this one would have done after it. */
  function leave(task: Task): void {
    const { slug } = task.item;
    const kept = task.retry?.branch ?? task.item.continue_branch;
    log(`${slug}: left: another run has it${kept === undefined ? "" : ` (what was done here is on ${kept})`}`);
    journal.write({ e: "left", slug });
    tell(slug, { state: "later", note: "another run has it" });
    // There may be room for something else now.
    state.settledSinceCensus += 1;
    for (const [other, { task: next, on }] of [...parked]) {
      if (!on.includes(slug) || next.work !== undefined || next.begun) continue;
      parked.delete(other);
      leave(next);
    }
  }

  /** An item without a branch waits for others: that costs it no attempt. */
  function skip(task: Task, on: string[], why: string, when: string): void {
    const { slug } = task.item;
    parked.set(slug, { task, on, why });
    journal.write({ e: "parked", slug, on, why });
    tell(slug, { state: "parked", note: why, asks: on.includes(OWNER), after: depsGraph.prereqs(slug) });
    log(`${slug}: parked ${when} until ${on.join(", ")}`);
  }

  async function researchTask(task: Task): Promise<void> {
    if (demand.shared && !(await demand.claim(task.item))) {
      researching.delete(task.item.slug);
      return leave(task);
    }
    const work = await item.research(task).catch((error: unknown): Work => {
      signal.throwIfAborted();
      if (error instanceof FatalRunError) return { item: task.item, required: [], research: null, crashed: firstLine(error) };
      return { item: task.item, required: [], research: null, crashed: firstLine(error) };
    });
    researching.delete(task.item.slug);
    if (state.halt === "fatal_env") {
      pool.unshift(task);
      return;
    }
    // What was decided once is not asked again: the item goes on without those that ended, and in the order it was given.
    const settledBefore = decidedOnce(task);
    const discovered = (work.research?.waits_for ?? []).filter((dep) => dep && dep !== task.item.slug && !(settledBefore && (dep === OWNER || ended(dep) !== undefined)));
    if (discovered.length > 0) {
      const asksOwner = discovered.includes(OWNER);
      const { unresolved, cycles } = linkDeps(task, discovered, {
        syncCard: true,
        note: discovered.some((dep) => dep !== OWNER) ? `Depends on prerequisite(s): ${discovered.filter((dep) => dep !== OWNER).join(", ")}` : undefined,
      });
      const waitOn = [...unresolved, ...(asksOwner || (cycles.length > 0 && !settledBefore) ? [OWNER] : [])];
      if (waitOn.length > 0) {
        const why =
          cycles.length > 0
            ? `dependency cycle with ${cycles.join(", ")}: how to order them`
            : `after ${waitOn.join(", ")}${work.research?.plan ? `: ${work.research.plan}` : ""}`;
        const nextTask: Task = work.research?.status === "ok"
          ? {
              ...task,
              work,
              touches: [...new Set([...gates.claimOf(work.research.touches), ...gates.claimOf(work.research.rewrites)])],
              rewrites: gates.claimOf(work.research.rewrites).filter((path) => isSplit(task) || !gates.claimOf(work.research!.changes).some((one) => one.startsWith(`${path}#`))),
              changes: gates.claimOf(work.research.changes),
            }
          : { ...task, work: undefined };
        return skip(nextTask, waitOn, why, "after Research");
      }
    }
    if (work.research?.status !== "ok") return settle(task, work);
    const [restructured, changes] = [gates.claimOf(work.research.rewrites), gates.claimOf(work.research.changes)];
    // A plan that names what it changes in a file keeps others from that, not from the whole file; a split moves everything in it.
    const rewrites = restructured.filter((path) => isSplit(task) || !changes.some((one) => one.startsWith(`${path}#`)));
    ready.push({ ...task, work, touches: [...new Set([...gates.claimOf(work.research.touches), ...restructured])], rewrites, changes });
  }

  async function writeTask(task: Task): Promise<void> {
    let work: Work = { ...task.work!, pass: { at: -1 } };
    try {
      for (const step of item.write) {
        work = await step(work);
        await followDiff(task, work);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof FatalRunError) {
        writing.delete(task.item.slug);
        claims.delete(task.item.slug);
        ready.unshift(task);
        return;
      }
      work = { ...work, crashed: firstLine(error) };
    }
    writing.delete(task.item.slug);
    if (state.halt === "fatal_env") {
      claims.delete(task.item.slug);
      ready.unshift(task);
      return;
    }
    settle(task, work);
  }

  /** The plan said which files an item edits; its branch says which it did. */
  async function followDiff(task: Task, work: Work): Promise<void> {
    const mine = claims.get(task.item.slug);
    if (mine === undefined || !work.impl?.branch) return;
    const changed = gates.claimOf(await repository.changed(branch, work.impl.branch));
    mine.touches = [...new Set([...mine.touches, ...changed])];
    task.touches = mine.touches;
  }

  const rounded = ({ repairs = 0 }: Work) => (repairs > 0 ? ` (after ${repairs} repair round${repairs === 1 ? "" : "s"})` : "");
  /** What a review still holds against a branch whose tests pass, or undefined. */
  const objection = (work: Work): string | undefined => (work.unresolved === undefined ? undefined : `review: ${work.unresolved.map((problem) => `[${problem.kind}] ${problem.title} (${problem.where})`).join("; ")}${rounded(work)}`);

  /** Why an attempt is not green, or undefined. */
  function failure(work: Work): string | undefined {
    const { research, impl, ports = [], verify, simplify, speed, earlier } = work;
    const failedPort = ports.find((port) => !green(port.result));
    if (work.crashed !== undefined) return `workflow error: ${work.crashed}`;
    if (research === null && !earlier) return "research failed";
    if (research !== null && research.status !== "ok") return `research blocked: ${research.plan}`;
    if (!impl || impl.status !== "green") return `implement: ${impl?.summary ?? "failed"}`;
    if (failedPort) return `port ${failedPort.backend}: ${failedPort.result?.summary ?? "failed"}`;
    if (work.fault !== undefined) return `${work.fault}${rounded(work)}`;
    const held = objection(work);
    if (held !== undefined) return held;
    // An item nobody holds to a speed has no such step.
    if (simplify !== undefined && (!green(simplify) || gates.usedForbidden(simplify.test_commands))) return `simplify: ${simplify?.summary ?? "failed"}`;
    if (!verify) return "verify: failed";
    if (speed?.unfair) return `timing: ${speed.note}`;
    if (!speed?.ok) return `speed gate: ${speed?.note ?? "untimed"}`;
    return undefined;
  }

  /** The step that got no answer, when that is what ended the attempt; undefined when an answer did. */
  function silentStep(work: Work): string | undefined {
    const { crashed, research, impl, ports = [], verify, fault, simplify } = work;
    if (crashed !== undefined) return crashed;
    if (research === null) return "research";
    if (impl === null && research.status === "ok") return "implement";
    if (!green(impl)) return undefined;
    const port = ports.find(({ result }) => !green(result));
    if (port !== undefined) return port.result === null ? `port to ${port.backend}` : undefined;
    if (verify === null) return "verify";
    if (fault !== undefined || work.unresolved !== undefined) return undefined;
    return simplify === null ? "simplify" : undefined;
  }

  /** Its code passed every check, and only its speed did not. */
  const tooSlow = (work: Work): boolean => failure(work) !== undefined && !work.earlier && work.crashed === undefined && work.fault === undefined && work.unresolved === undefined && green(work.impl) && (work.simplify === undefined || green(work.simplify)) && Boolean(work.verify) && work.speed?.ok === false;

  /** Its repair rounds are used up; with none at all, a fresh agent does what a repair would. The target branch is red until an item in knownRed is right, so that one goes on. */
  const skipped = (work: Work): boolean => work.spent === true && tuning.roundsOf(work.item.slug) > 0 && !knownRed.has(work.item.slug);

  /** Another attempt would end like this one and the last: how to go on is decided first. The last attempt an item may have ends it anyway. */
  function stuck({ retry }: Task, work: Work, why: string): boolean {
    if (retry === undefined || retry.attempt + 1 >= maxItemAttempts || !work.impl?.branch) return false;
    if (tooSlow(work)) return retry.tune !== undefined && !(work.rounds ?? []).some((round) => round.kept);
    return (work.impl.status !== "green" && work.impl.same_obstacle === true) || gates.sameReason(retry.why, why);
  }

  /** Judge what an item's steps returned: merge queue, a decision, another attempt on its kept branch, or blocked. */
  function settle(task: Task, work: Work): void {
    const { slug } = task.item;
    // Its author looked before it wrote: what the item builds on is not there. After a decision it is not asked again.
    const lacks = work.impl?.status === "blocked" && !work.impl.branch && task.retry === undefined && !decidedOnce(task) ? (work.impl.waits_for ?? []).filter((one) => one !== OWNER && one !== slug && !there().has(one)) : [];
    if (lacks.length > 0) {
      const { unresolved, cycles } = linkDeps(task, lacks, { syncCard: true, note: `Depends on prerequisite(s): ${lacks.join(", ")}` });
      const on = [...unresolved, ...(cycles.length > 0 ? [OWNER] : [])];
      claims.delete(slug);
      return skip({ ...task, work: { item: task.item, required: work.required, research: work.research } }, on, cycles.length > 0 ? `dependency cycle with ${cycles.join(", ")}: how to order them` : `after ${on.join(", ")}: ${work.impl!.summary}`, "before a line was written");
    }
    const why = failure(work);
    if (why !== undefined) {
      const on = waitsFor(task, work);
      if (task.retry !== undefined && decidedOnce(task) && on.some((one) => one === OWNER || ended(one) !== undefined)) {
        // To ask again after a decision is an attempt, or it would never end.
        const attempt = task.retry.attempt + 1;
        return attempt < maxItemAttempts ? park(task, work, why, on, { attempt }) : giveBack(task, work, why);
      }
      if (on.length > 0) return park(task, work, why, on);
      const step = silentStep(work);
      if (step !== undefined) return again(task, work, step);
      // The speed asked for stays as it is: an item that was worked on for it as often as it may is given up.
      if (tooSlow(work) && maxOptimizeRounds > 0 && (work.tuned ?? 0) >= maxOptimizeRounds) return giveBack(task, work, `${why}, after ${work.tuned} rounds of work on its speed`, true);
      if (skipped(work)) return giveBack(task, work, `${why}. Its ${tuning.roundsOf(slug)} repair rounds are used up: skipped`, true);
      if (stuck(task, work, why)) return park(task, work, `${why}. That stopped it twice in a row`, [OWNER], { attempt: (task.retry?.attempt ?? 0) + 1 });
      return giveBack(task, work, why);
    }
    const hold = gates.holdReason(task.item, work.verify!, gates.evidenceVerdict(work.required, work.verify!, work.evidence ?? []));
    const done = doneOf(task, work);
    log(`${slug}: green (${done.speed}${done.accuracy === "exact" ? "" : `; ${done.accuracy}`})`);
    approving.set(slug, task);
    tell(slug, { state: "green", note: `its lead has the reports; ${done.speed}`, ...judged(work) });
    spawn(judge(task, work, done, hold));
  }

  /** Nothing goes into the target branch before the lead of its area said so. */
  async function judge(task: Task, work: Work, done: Done, hold: string | undefined): Promise<void> {
    const { slug } = task.item;
    const refused = (work.refused ?? []).map(({ title, why }) => `"${title}" was found and not repaired: ${why}`);
    const quick = settings.merge === undefined ? "" : " The project's quick check passed on that commit. It runs again on the merged result, and the complete suites after the merge.";
    const since = work.checked === undefined || work.checked === work.verify!.head_sha ? "" : ` That report is of commit ${work.verify!.head_sha ?? "(not said)"}; what was repaired after it was looked at by whoever had found it, up to ${work.checked}.${quick}`;
    const text =
      `${slug}: ${task.item.title}. Acceptance: ${task.item.acceptance}. Branch ${done.branch}${done.worktree ? ` in ${done.worktree}` : ""}, against ${branch}. ` +
      `The reviewer: ${work.reviewed ?? "no review in this attempt"}. The verifier: ${work.verify!.summary}.${since} Accuracy: ${done.accuracy}. Speed: ${done.speed}. Repair rounds: ${work.repairs ?? 0}. Evidence: ${done.evidence.join(", ") || "none"}. ` +
      `HELD AGAINST IT: ${[...(hold === undefined ? [] : [hold]), ...refused].join("; ") || "nothing"}.`;
    let ruling;
    try {
      ruling = await leads.ask(task.item, { kind: "merge", key: stepKey(slug, task.retry, `merge${task.merges ? `-${task.merges}` : ""}`), ...(work.pass && { pass: work.pass }), text });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof FatalRunError)) throw error;
      approving.delete(slug);
      return void ready.unshift(task);
    }
    approving.delete(slug);
    wake();
    if (ruling?.decision === "accept") return approve(task, work, { ...done, ...((hold !== undefined || refused.length > 0) && { why: [hold, ...refused].filter(Boolean).join("; "), decision: ruling.text }) });
    if (ruling?.decision === "go_on") return giveBack(task, { ...work, sentBack: true }, `its lead sent it back: ${ruling.text}`, false, false, true);
    holdBack(task, work, done, [hold, ruling === null ? "nobody approved its merge" : `its lead could not settle it${ruling.text ? `: ${ruling.text}` : ""}`].filter(Boolean).join("; "));
  }

  /** Verified, and nothing is held against it any more: it waits for its merge. */
  function approve(task: Task, work: Work, done: Done): void {
    const { slug } = task.item;
    tell(slug, { state: "green", note: done.speed, ...judged(work) });
    journal.write({ e: "verified", slug, fp: verifyFp, done, ...(task.merges !== undefined && { settledTimes: task.merges }), ...(run.trunk === undefined && state.head !== undefined && { targetHead: state.head }) });
    // Settled and verified again: the count goes on, so that no item is settled for ever.
    mergeQueue.push({ task, work, done, ...(task.merges !== undefined && { settledTimes: task.merges }) });
  }

  const judged = ({ speed }: Work) => ({ ...(speed?.speeds && { speeds: speed.speeds }), ...(speed?.needs && { needs: speed.needs }) });

  /** What the merge step and the ledger are told about it. */
  function doneOf(task: Task, work: Work): Done {
    const verifiedSha = work.checked && /^[0-9a-f]{7,40}$/i.test(work.checked) ? work.checked : work.verify?.head_sha;
    return {
      closes: task.item.closes ?? [],
      repairs: work.repairs,
      evidence: (work.evidence ?? work.verify!.evidence ?? []).map((entry) => entry.path).filter(Boolean),
      slug: task.item.slug,
      kind: task.item.kind,
      branch: work.impl!.branch,
      worktree: work.impl!.worktree_path,
      ...(verifiedSha && /^[0-9a-f]{7,40}$/i.test(verifiedSha) && { verified_commit: verifiedSha }),
      backends: work.required,
      speed: work.speed?.note ?? "not judged",
      accuracy: gates.accuracyVerdict(work.required, work.verify!).note || "exact",
      optimize: (work.rounds ?? []).map((round) => round.note),
    };
  }

  /** Its tests pass, and something is held against it that they cannot settle. */
  function holdBack(task: Task, work: Work, done: Done, why: string): void {
    park(task, work, why, [OWNER], { attempt: (task.retry?.attempt ?? 0) + 1 }, { task, work, done });
  }

  /** What must be merged or decided before another attempt can change anything. */
  function waitsFor(task: Task, work: Work): string[] {
    if (!work.impl?.branch) return [];
    const merged = there();
    const slow = work.speed?.ok === false ? (work.waits ?? []) : [];
    const named = [work.impl, ...(work.ports ?? []).map((port) => port.result), work.verify].flatMap((step) => (green(step) ? [] : ((step as Stage | Verify | null)?.waits_for ?? []))).concat(slow);
    return [...new Set(named)].filter((slug) => slug !== task.item.slug && !merged.has(slug));
  }

  /** The item with what it needs to go on: its kept branch, and why it stopped. */
  function onward(task: Task, work: Work, retry: Omit<Retry, "worktree">): Task & { retry: Retry } {
    const worktree = work.impl?.worktree_path ?? task.retry?.worktree;
    // Right and only too slow: the next attempt starts at Optimize, with the verification it has.
    const tune = tooSlow(work) && maxOptimizeRounds > 0 ? { impl: work.impl!, verify: work.timed ?? work.verify!, speed: work.speed!, evidence: work.evidence, checked: work.checked, faults: work.faults } : undefined;
    // Verified, and its lead asks for something more: its author does that, and nothing else is done again.
    const amend = work.sentBack && !work.earlier && work.impl && work.verify ? { impl: work.impl, verify: work.timed ?? work.verify, speed: work.speed, evidence: work.evidence, checked: work.checked, faults: work.faults, author: work.author, reviewed: work.reviewed, refused: work.refused } : undefined;
    const next: Retry = { ...retry, ...(work.tuned && { tuned: work.tuned }), ...(worktree !== undefined && { worktree }), ...(tune !== undefined && { tune }), ...(amend !== undefined && { amend }) };
    return { ...task, retry: next, silent: 0, carried: next.reverted === true, merges: undefined, work: { item: task.item, retry: next, required: work.required, research: work.research } };
  }

  /** Set an item aside until what it waits for is merged or decided. It was no attempt unless `again` says so, and it keeps no file from the item it waits for. */
  function park(task: Task, work: Work, why: string, on: string[], again: Pick<Retry, "attempt" | "waited"> = { attempt: task.retry?.attempt ?? 0, waited: (task.retry?.waited ?? 0) + 1 }, verified?: Parked["verified"]): void {
    const { slug } = task.item;
    const prereqs = on.filter((one) => one !== OWNER);
    const { unresolved, cycles } = prereqs.length > 0
      ? linkDeps(task, prereqs, { syncCard: true, note: `Depends on prerequisite(s): ${prereqs.join(", ")}` })
      : { unresolved: [], cycles: [] };
    const waitOn = [...new Set([...unresolved, ...(on.includes(OWNER) || cycles.length > 0 ? [OWNER] : [])])];
    const reason = cycles.length > 0 ? `${why} (dependency cycle with ${cycles.join(", ")})` : why;
    const kept = work.impl!.branch!;
    const next = onward(task, work, { branch: kept, why: reason, ...again });
    parked.set(slug, { task: next, on: waitOn, ...(verified && { verified }) });
    log(`${slug}: set aside until ${waitOn.join(", ")}: ${reason}`);
    finish(task, work, "in_progress", { why: reason, branch: kept, waits_for: waitOn }, next.retry, waitOn);
    claims.delete(slug);
  }

  /** Take up the items that waited only for what is merged now. */
  function unpark(): void {
    const merged = there();
    for (const [slug, held] of parked) {
      const { task, on } = held;
      const remaining = [...new Set([...on.filter((one) => one === OWNER || !merged.has(one)), ...depsGraph.unresolved(slug, merged)])];
      if (remaining.length > 0) {
        if (remaining.length !== on.length) {
          parked.set(slug, { ...held, on: remaining });
          tell(slug, { state: "parked", ...(!remaining.includes(OWNER) && { note: `after ${remaining.join(", ")}` }), asks: remaining.includes(OWNER) });
        }
        continue;
      }
      parked.delete(slug);
      if (task.work === undefined) pool.push(task);
      else ready.unshift(task);
      tell(slug, { state: "queued", note: undefined, asks: false });
      log(`${slug}: goes on${on.length > 0 ? `, ${on.join(", ")} merged` : ""}`);
    }
  }

  /** A step got no answer. That costs the item no attempt: its finished steps are kept, and it goes on at this one. */
  function again(task: Task, work: Work, step: string): void {
    const silent = (task.silent ?? 0) + 1;
    if (silent >= SILENT_ATTEMPTS && calls.silent < Math.max(agents, 4)) return giveBack(task, work, `no agent answered at ${step}, ${silent} times`, true);
    log(`${task.item.slug}: no answer at ${step}; it goes on there`);
    claims.delete(task.item.slug);
    tell(task.item.slug, { state: "queued", note: `no answer at ${step}` });
    const next = { ...task, silent, begun: true };
    if (work.research === null) pool.push(next);
    else ready.push(next);
  }

  /** An item that did not make it: once more on its kept branch, or blocked. */
  function giveBack(task: Task, work: Work, why: string, last = false, reverted = false, carried = reverted): void {
    const { slug } = task.item;
    // Nothing of its research is here: it is read again and goes on from its branch.
    if (work.earlier && !carried) {
      log(`${slug}: worked on again: ${why}`);
      return take({ ...task, item: { ...task.item, continue_why: why } }, true);
    }
    // An item merged by an earlier part of the run knows its attempts only from the record.
    const attempt = (task.retry?.attempt ?? Math.max(0, ...settled.filter((entry) => entry.slug === slug).map((entry) => entry.note.attempt ?? 0))) + 1;
    const kept = work.impl?.branch ?? task.retry?.branch ?? task.item.continue_branch ?? null;
    const researched = work.earlier === true || work.research?.status === "ok";
    // Work left on a kept branch is unfinished, not blocked: it goes on, up to max_item_attempts.
    if (last || kept === null || !researched || attempt >= maxItemAttempts) {
      const reason = kept !== null && researched && attempt > 1 ? `${why} (gave up after ${attempt} attempts)` : why;
      // Its tests pass and only a review still objects: whether that holds it up is decided, after every attempt.
      if (work.unresolved !== undefined && work.verify) return holdBack(task, work, doneOf(task, work), reason);
      log(`${slug}: ${reason}`);
      return finish(task, work, "blocked", { why: reason, branch: kept });
    }
    const next = { ...onward(task, work, { branch: kept, why, attempt, ...(reverted && { reverted }) }), carried };
    log(`${slug}: ${resting(next) ? "left for the next run, no census is to come" : `continues next (attempt ${attempt}/${maxItemAttempts})`}: ${why}`);
    if (work.earlier) pool.unshift({ ...next, work: undefined });
    else ready.unshift(next);
    finish(task, work, "in_progress", { why, branch: kept, attempt }, next.retry);
  }

  function finish(task: Task, work: Work, outcome: Outcome, note: Settled["note"], retry?: Retry, on?: string[]): void {
    const { slug } = task.item;
    // A branch that goes on still holds its edits, so its files stay taken.
    if (retry === undefined) claims.delete(slug);
    state.settledSinceCensus += 1;
    state.failStreak = outcome === "blocked" ? state.failStreak + 1 : 0;
    const entry: Settled = {
      slug,
      outcome,
      wave: task.round,
      note,
      fault: work.fault,
      repairs: work.repairs,
      research: work.research?.status,
      implement: work.impl?.summary,
      verify: work.verify?.summary,
      rounds: work.rounds?.map((round) => round.note),
      follow_ups: work.followUps ?? work.faults,
      worktree: work.impl?.worktree_path,
    };
    settled.push(entry);
    tell(slug, { state: stateOf(entry), note: note.why ?? note.speed, asks: on?.includes(OWNER) ?? false, redo: retry && (retry.tune === undefined ? "failed" : "slow"), ...judged(work) });
    if (outcome === "in_progress") demand.settle(task.item, { state: "claimed", note: `taken up again: ${note.why ?? ""}` });
    else demand.settle(task.item, { state: outcome, note: [note.why ?? note.speed, note.branch && `branch ${note.branch}`].filter(Boolean).join("; "), ...(note.merge && { commit: note.merge }) });
    journal.write({ e: "settled", settled: entry, ...(retry !== undefined && { retry }), ...(on !== undefined && { on }) });
    if (outcome === "merged") unpark();
    else if (outcome === "blocked" || outcome === "handed_over") {
      // What waits for it would wait for ever. Those further down wait for these, and hear of it when one of them ends.
      for (const depSlug of depsGraph.dependents(slug)) {
        const waiting = parked.get(depSlug);
        if (waiting === undefined || waiting.on.includes(OWNER)) continue;
        const nextOn = [...new Set([...waiting.on, OWNER])];
        const why = `prerequisite ${slug} ended as ${outcome}${note.why ? ` (${note.why})` : ""}`;
        parked.set(depSlug, { ...waiting, on: nextOn, why });
        journal.write({ e: "parked", slug: depSlug, on: nextOn, why });
        tell(depSlug, { state: "parked", note: why, asks: true });
        demand.syncDeps(waiting.task.item, why);
        log(`${depSlug}: to be decided, because prerequisite ${slug} is ${outcome}`);
      }
    }
  }

  return { take, receive, undecided, decide, researchTask, writeTask, settle, giveBack, finish, unpark };
}
