/**
 * One item on its way: taken, written and reviewed, ruled on by its lead;
 * then the merge queue, another attempt on its kept branch, or blocked.
 * Nothing else says how an attempt ended. No person is asked anything: what an
 * item cannot settle by itself its lead does.
 */
import { firstLine } from "./calls.js";
import { FatalRunError } from "./errors.js";
import { green } from "./gates.js";
import { stepKey } from "./journal.js";
import { type Run, SILENT_ATTEMPTS, stateOf } from "./run.js";
import { DECIDED, decided, type Done, type Item, type Message, type Outcome, OWNER, type Retry, type Ruling, type Settled, type Task, type Work } from "./types.js";

export type Lifecycle = ReturnType<typeof lifecycle>;

export function lifecycle(run: Run) {
  const { state, settings, usableNames, branch, verifyFp, gates, calls, leads, journal, repository, signal, log, item, pool, writing, approving, mergeQueue, parked, deciding, depsGraph, claims, settled, areaOf, taken, rounds, tell, told, touchesOf, resting, there, wake, spawn, demand } = run;
  const { agents, cpuFirst, newItems, maxItemAttempts, deliver } = settings;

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
    const one: Task = { ...task, ...touchesOf(task.item), ...(next !== undefined && { item: { ...task.item, backends: ["cpu"] } }) };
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
    finish({ item, round: wave, touches: [], rewrites: [] }, { item, required: [] }, "in_progress", { why: retry.why, branch, attempt: retry.attempt }, retry);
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

  /** Its lead says how an item goes on that waits for a decision. Without an answer it stays set aside, for when the run is carried on. */
  async function decide(slug: string): Promise<void> {
    deciding.add(slug);
    const { task, why, on: before } = parked.get(slug)!;
    const { retry } = task;
    const gone = before.flatMap((one) => ended(one) ?? []).map((entry) => `prerequisite ${entry.slug} ended as ${entry.outcome}${entry.note.why ? ` (${entry.note.why})` : ""}`);
    const question = why ?? (gone.length > 0 ? gone.join("; ") : (retry?.why ?? "how it is to go on"));
    tell(slug, { state: "parked", note: question, asks: true });
    const kept = retry?.branch ?? task.item.continue_branch;
    const moved = (kept === undefined ? undefined : await repository.changed(kept, branch)) ?? [];
    const ruling = await leads.ask(task.item, {
      kind: "stuck",
      key: stepKey(slug, retry, `decide-${[...before].sort().join("+")}`),
      text:
        `${slug}: ${task.item.title}. It is set aside until it is decided: ${question}. ${kept === undefined ? "Nothing is written yet." : `Its branch: ${kept}.`}` +
        `${moved.length > 0 ? ` Since that left ${branch}, ${moved.length} files changed there: ${moved.slice(0, 40).join(", ")}${moved.length > 40 ? ", …" : ""}. Look whether what it lacks is there by now.` : ""}` +
        " It cannot be accepted. Where it waited for items that ended without a merge, go_on means without them: say what stands in for them.",
    });
    const now = parked.get(slug);
    if (now === undefined) return void deciding.delete(slug);
    if (ruling === null) return log(`${slug}: nobody decided; it stays set aside: ${question}`);
    deciding.delete(slug);
    const { decision, text } = ruling;
    tell(slug, { decision: text });
    if (decision !== "go_on") {
      parked.delete(slug);
      const work: Work = { item: task.item, required: [], ...(retry && { impl: { status: "blocked", summary: question, branch: retry.branch, worktree_path: retry.worktree } }) };
      return finish(task, work, "blocked", { why: `${question} (given up: ${text})`, branch: kept ?? null });
    }
    // What ended without a merge is waited for no longer.
    const without = [...new Set([...now.on, ...depsGraph.prereqs(slug)])].filter((one) => ended(one) !== undefined);
    journal.write({ e: "decided", slug, text, ...(without.length > 0 && { without }) });
    depsGraph.drop(slug, without);
    const item = { ...now.task.item, ...(retry === undefined && { decision: text }), ...(now.task.item.after && { after: now.task.item.after.filter((one) => !without.includes(one)) }) };
    parked.set(slug, {
      // It was asked for, so it is also done when no census is left.
      task: { ...now.task, item, carried: true, ...(retry && { retry: decided(retry, text) }) },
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
      if (!on.includes(slug) || next.retry !== undefined || next.begun) continue;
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

  async function writeTask(task: Task): Promise<void> {
    const { slug } = task.item;
    if (demand.shared && task.retry === undefined && !(await demand.claim(task.item))) {
      writing.delete(slug);
      claims.delete(slug);
      return leave(task);
    }
    const required = ["cpu", ...(task.item.backends ?? usableNames).filter((name) => name !== "cpu" && usableNames.includes(name))];
    const builds = depsGraph.prereqs(slug).flatMap((one) => settled.findLast((entry) => (entry.slug === one || entry.note.closes?.includes(one)) && entry.outcome === "merged")?.note.handover?.replace(/^/, `[${one}] `) ?? []).join("\n");
    let work: Work = { item: task.item, required, pass: { at: -1 }, ...(builds !== "" && { builds }), ...(task.retry !== undefined && { retry: task.retry, ...(task.retry.handover !== undefined && { handover: task.retry.handover }) }) };
    try {
      // How much an item needs depends on how hard it is: its lead says so, for all that begin at the same moment in one turn.
      const claim = stepKey(slug, undefined, "claim");
      const fresh = task.retry === undefined && task.item.continue_branch === undefined;
      const order = fresh
        ? await leads.ask(task.item, { kind: "claim", key: claim, pass: work.pass!, text: `${slug} (${task.item.kind}): ${JSON.stringify(task.item)}. Backends: ${required.join(", ")}.${builds === "" ? "" : ` The worker is told what it builds on: ${builds.replace(/\s+/g, " ")}`}` })
        : (journal.answer(claim)?.value as Ruling | undefined);
      if (fresh && order?.decision === "give_up" && !decidedOnce(task)) {
        writing.delete(slug);
        return finish(task, work, "blocked", { why: `its lead did not take it on: ${order.text}`, branch: null });
      }
      if (order) work.order = order;
      for (const step of item.write) {
        work = await step(work);
        await followDiff(task, work);
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof FatalRunError)) work = { ...work, crashed: firstLine(error) };
    }
    writing.delete(slug);
    if (state.halt === "fatal_env") {
      claims.delete(slug);
      pool.unshift({ ...task, begun: true });
      return;
    }
    settle(task, work);
  }

  /** The census said which files an item edits; its branch says which it did. */
  async function followDiff(task: Task, work: Work): Promise<void> {
    const mine = claims.get(task.item.slug);
    if (mine === undefined || !work.impl?.branch) return;
    const changed = gates.claimOf(await repository.changed(branch, work.impl.branch));
    mine.touches = [...new Set([...mine.touches, ...changed])];
    task.touches = mine.touches;
  }

  const rounded = ({ repairs = 0 }: Work) => (repairs > 0 ? ` (after ${repairs} repair round${repairs === 1 ? "" : "s"})` : "");
  /** Why an attempt is not green, or undefined. */
  function failure(work: Work): string | undefined {
    const { impl, review, fault, open = [], speed } = work;
    if (work.crashed !== undefined) return `workflow error: ${work.crashed}`;
    if (!green(impl)) return `implement: ${impl?.summary ?? "failed"}`;
    if (fault !== undefined) return `${fault}${rounded(work)}`;
    if (!review) return "review: failed";
    if (open.length > 0) return `review: ${open.map(({ kind, title, where, evidence }) => `[${kind}] ${title} (${where}): ${evidence}`).join("; ")}${rounded(work)}`;
    return speed?.ok ? undefined : `timing: ${speed?.note ?? "untimed"}`;
  }

  /** The step that got no answer, when that is what ended the attempt; undefined when an answer did. */
  const silentStep = ({ crashed, impl, review, fault }: Work): string | undefined => crashed ?? (impl === null ? "implement" : green(impl) && fault === undefined && review === null ? "review" : undefined);

  /** Judge what an item's steps returned: to its lead for the merge, or for how it goes on; or it waits for something else. */
  function settle(task: Task, work: Work): void {
    const { slug } = task.item;
    // Its worker looked before it wrote: what the item builds on is not there. After a decision it is not asked again.
    const lacks = work.impl?.status === "blocked" && !work.impl.branch && task.retry === undefined && !decidedOnce(task) ? (work.impl.waits_for ?? []).filter((one) => one !== OWNER && one !== slug && !there().has(one)) : [];
    if (lacks.length > 0) {
      const { unresolved, cycles } = linkDeps(task, lacks, { syncCard: true, note: `Depends on prerequisite(s): ${lacks.join(", ")}` });
      const on = [...unresolved, ...(cycles.length > 0 ? [OWNER] : [])];
      claims.delete(slug);
      return skip(task, on, cycles.length > 0 ? `dependency cycle with ${cycles.join(", ")}: how to order them` : `after ${on.join(", ")}: ${work.impl!.summary}`, "before a line was written");
    }
    const why = failure(work);
    if (why === undefined) {
      const done = doneOf(task, work);
      log(`${slug}: green (${done.speed}${done.accuracy === "exact" ? "" : `; ${done.accuracy}`})`);
      tell(slug, { state: "green", note: `its lead has the report; ${done.speed}`, ...judged(work) });
      return void spawn(judge(task, work, done));
    }
    const on = waitsFor(task, work);
    // To ask again after a decision is an attempt, or it would never end.
    if (on.length > 0 && !(task.retry !== undefined && decidedOnce(task) && on.some((one) => one === OWNER || ended(one) !== undefined))) return park(task, work, why, on);
    const step = silentStep(work);
    if (step !== undefined) return again(task, work, step);
    if ((work.impl?.branch ?? task.retry?.branch ?? task.item.continue_branch) === undefined) {
      claims.delete(slug);
      if (!decidedOnce(task)) return skip(task, [OWNER], why, "before a line was written,");
      return finish(task, work, "blocked", { why, branch: null });
    }
    spawn(rescue(task, work, why));
  }

  /** The lead's word on a branch. Meanwhile the item holds no place; undefined when the environment broke and the item waits as it was. */
  async function ruled(task: Task, work: Work, kind: "merge" | "stuck", text: string): Promise<Ruling | null | undefined> {
    const { slug } = task.item;
    approving.set(slug, task);
    try {
      return await leads.ask(task.item, { kind, key: stepKey(slug, task.retry, `${kind}${task.merges ? `-${task.merges}` : ""}`), ...(work.pass && { pass: work.pass }), text });
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof FatalRunError)) throw error;
      pool.unshift({ ...task, begun: true });
      return undefined;
    } finally {
      approving.delete(slug);
      wake();
    }
  }

  /** What a lead has to know of a branch to rule on it. */
  const about = (task: Task, work: Work): string => `${task.item.slug}: ${task.item.title}. Acceptance: ${task.item.acceptance}. Branch ${work.impl?.branch ?? task.retry?.branch}${work.impl?.worktree_path ? ` in ${work.impl.worktree_path}` : ""}, against ${branch}. Attempt ${(task.retry?.attempt ?? 0) + 1} of ${maxItemAttempts}${rounded(work)}. ${work.handover ? `What the worker left: ${work.handover.replace(/\s+/g, " ")} ` : ""}`;

  /** Nothing goes into the target branch before the lead of its area said so. */
  async function judge(task: Task, work: Work, done: Done): Promise<void> {
    const review = work.review!;
    const hold = gates.holdReason(task.item, work.required, review);
    const ruling = await ruled(task, work, "merge", `${about(task, work)}The worker: ${work.impl!.summary}. The reviewer: ${review.summary}. Accuracy: ${done.accuracy}. Speed: ${done.speed}. Evidence: ${done.evidence.join(", ") || "none"}. HELD AGAINST IT: ${hold ?? "nothing"}.`);
    if (ruling === undefined) return;
    if (ruling?.decision === "accept") return approve(task, work, { ...done, ...(hold !== undefined && { why: hold, decision: ruling.text }) });
    if (ruling?.decision === "go_on") return giveBack(task, work, `its lead sent it back: ${ruling.text}`, true);
    if (ruling === null) return finish(task, work, "handed_over", { ...done, why: "it passed, and its lead gave no answer" });
    finish(task, work, "blocked", { why: `its lead gave it up: ${ruling.text}`, branch: work.impl!.branch ?? null });
  }

  /** Worker and reviewer did not get it right in the rounds they have: its lead changes the design, takes it as it is, or gives it up. */
  async function rescue(task: Task, work: Work, why: string): Promise<void> {
    const { slug } = task.item;
    const sound = work.review != null && work.fault === undefined && gates.reviewFault(work.required, work.review) === undefined;
    const last = (task.retry?.attempt ?? 0) + 1 >= maxItemAttempts;
    if (last && !sound) return giveBack(task, work, why);
    tell(slug, { state: "writing", note: `its lead looks at it: ${why}` });
    const same = task.retry !== undefined && gates.sameReason(task.retry.why, why) ? "The attempt before this one ended in the same way. " : "";
    const ruling = await ruled(task, work, "stuck", `${about(task, work)}${same}WHAT IS WRONG STILL: ${why}. ${work.mended ? `The worker said last: ${work.mended}. ` : ""}${sound ? "Its tests pass and its accuracy holds, so it can be accepted." : "It cannot be accepted: a test, its accuracy or a check fails."}${last ? " It has no further attempt." : ""}`);
    if (ruling === undefined) return;
    if (ruling?.decision === "accept" && sound) return approve(task, work, { ...doneOf(task, work), why, decision: ruling.text });
    if (ruling?.decision === "go_on" && !last) return giveBack(task, work, `${why}. ITS LEAD: ${ruling.text}`, true);
    if (ruling === null) return giveBack(task, work, why);
    finish(task, work, "blocked", { why: `${why} (given up: ${ruling.text})`, branch: work.impl?.branch ?? task.retry?.branch ?? null });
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
    const verifiedSha = work.checked;
    return {
      closes: task.item.closes ?? [],
      repairs: work.repairs,
      evidence: (work.review!.evidence ?? []).map((entry) => entry.path).filter(Boolean),
      slug: task.item.slug,
      kind: task.item.kind,
      branch: work.impl!.branch,
      worktree: work.impl!.worktree_path,
      ...(work.handover && { handover: work.handover }),
      ...(verifiedSha && /^[0-9a-f]{7,40}$/i.test(verifiedSha) && { verified_commit: verifiedSha }),
      backends: work.required,
      speed: work.speed?.note ?? "not judged",
      accuracy: gates.accuracyVerdict(work.required, work.review!).note || "exact",
    };
  }

  /** What must be merged or decided before another attempt can change anything. */
  function waitsFor(task: Task, work: Work): string[] {
    if (!work.impl?.branch) return [];
    const merged = there();
    const named = [work.impl, work.review].flatMap((step) => (step && !green(step) ? (step.waits_for ?? []) : []));
    return [...new Set(named)].filter((slug) => slug !== task.item.slug && !merged.has(slug));
  }

  /** The item with what it needs to go on: its kept branch, why it stopped, and the conversations it goes on in. */
  function onward(task: Task, work: Work, retry: Omit<Retry, "worktree" | "author" | "reviewer">): Task & { retry: Retry } {
    const worktree = work.impl?.worktree_path ?? task.retry?.worktree;
    const { author = task.retry?.author, reviewer = task.retry?.reviewer } = work;
    return { ...task, retry: { ...retry, ...(worktree !== undefined && { worktree }), ...(author !== undefined && { author }), ...(reviewer !== undefined && { reviewer }), ...(work.handover && { handover: work.handover }) }, silent: 0, carried: retry.reverted === true, merges: undefined };
  }

  /** Set an item aside until what it waits for is merged or decided. It was no attempt unless `again` says so, and it keeps no file from the item it waits for. */
  function park(task: Task, work: Work, why: string, on: string[], again: Pick<Retry, "attempt" | "waited"> = { attempt: task.retry?.attempt ?? 0, waited: (task.retry?.waited ?? 0) + 1 }): void {
    const { slug } = task.item;
    const prereqs = on.filter((one) => one !== OWNER);
    const { unresolved, cycles } = prereqs.length > 0
      ? linkDeps(task, prereqs, { syncCard: true, note: `Depends on prerequisite(s): ${prereqs.join(", ")}` })
      : { unresolved: [], cycles: [] };
    const waitOn = [...new Set([...unresolved, ...(on.includes(OWNER) || cycles.length > 0 ? [OWNER] : [])])];
    const reason = cycles.length > 0 ? `${why} (dependency cycle with ${cycles.join(", ")})` : why;
    const kept = work.impl!.branch!;
    const next = onward(task, work, { branch: kept, why: reason, ...again });
    parked.set(slug, { task: next, on: waitOn });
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
      if (task.retry === undefined) pool.push(task);
      else pool.unshift(task);
      tell(slug, { state: "queued", note: undefined, asks: false });
      log(`${slug}: goes on${on.length > 0 ? `, ${on.join(", ")} merged` : ""}`);
    }
  }

  /** A step got no answer. That costs the item no attempt: its finished steps are kept, and it goes on at this one. */
  function again(task: Task, work: Work, step: string): void {
    const silent = (task.silent ?? 0) + 1;
    if (silent >= SILENT_ATTEMPTS && calls.silent < Math.max(agents, 4)) return finish(task, work, "blocked", { why: `no agent answered at ${step}, ${silent} times`, branch: work.impl?.branch ?? task.retry?.branch ?? null });
    log(`${task.item.slug}: no answer at ${step}; it goes on there`);
    claims.delete(task.item.slug);
    tell(task.item.slug, { state: "queued", note: `no answer at ${step}` });
    pool.push({ ...task, silent, begun: true });
  }

  /** An item that did not make it: once more on its kept branch, or blocked. `carried`: also when no census is to come. `reverted`: its merge was taken out again. */
  function giveBack(task: Task, work: Work, why: string, carried = false, reverted = false): void {
    const { slug } = task.item;
    // Nothing of its steps is here: it goes on from its branch like one that another run left.
    if (work.earlier && !carried) {
      log(`${slug}: worked on again: ${why}`);
      return take({ ...task, item: { ...task.item, continue_why: why } }, true);
    }
    // An item merged by an earlier part of the run knows its attempts only from the record.
    const attempt = (task.retry?.attempt ?? Math.max(0, ...settled.filter((entry) => entry.slug === slug).map((entry) => entry.note.attempt ?? 0))) + 1;
    const kept = work.impl?.branch ?? task.retry?.branch ?? task.item.continue_branch ?? null;
    // Work left on a kept branch is unfinished, not blocked: it goes on, up to max_item_attempts.
    if (kept === null || attempt >= maxItemAttempts) {
      const reason = kept !== null && attempt > 1 ? `${why} (gave up after ${attempt} attempts)` : why;
      log(`${slug}: ${reason}`);
      return finish(task, work, "blocked", { why: reason, branch: kept });
    }
    const next = { ...onward(task, work, { branch: kept, why, attempt, ...(reverted && { reverted }) }), carried };
    log(`${slug}: ${resting(next) ? "left for the next run, no census is to come" : `continues next (attempt ${attempt + 1}/${maxItemAttempts})`}: ${why}`);
    pool.unshift(next);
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
      implement: work.impl?.summary,
      review: work.review?.summary,
      follow_ups: work.review?.suggestions,
      worktree: work.impl?.worktree_path,
    };
    settled.push(entry);
    tell(slug, { state: stateOf(entry), note: note.why ?? note.speed, asks: on?.includes(OWNER) ?? false, redo: retry && (work.speed?.ok === false && work.fault === undefined ? "slow" : "failed"), ...judged(work) });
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

  return { take, receive, undecided, decide, writeTask, settle, giveBack, finish, unpark };
}
