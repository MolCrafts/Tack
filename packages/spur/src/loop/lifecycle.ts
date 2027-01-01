/**
 * One item on its way: taken, written and reviewed, ruled on by its lead;
 * then the merge queue, another attempt on its kept branch, or blocked.
 * Nothing else says how an attempt ended. No person is asked anything: what an
 * item cannot settle by itself its lead does.
 */
import { firstLine } from "./calls.js";
import { green } from "./gates.js";
import { stepKey } from "./journal.js";
import { type Run, SILENT_ATTEMPTS, stateOf } from "./run.js";
import { DECIDED, decided, type Done, type Item, type Outcome, OWNER, type Retry, type Ruling, type Settled, type Task, type Work } from "./types.js";

export type Lifecycle = ReturnType<typeof lifecycle>;

export function lifecycle(run: Run) {
  const { state, settings, usableNames, branch, verifyFp, gates, calls, leads, journal, repository, signal, log, item, pool, writing, approving, mergeQueue, parked, depsGraph, claims, settled, areaOf, taken, rounds, tell, told, touchesOf, isSplit, held, resting, there, wake, spawn, demand } = run;
  const { agents, cpuFirst, newItems, splitBefore, maxItemAttempts } = settings;

  /** Records what an item builds on, and says what it has to wait for: its lead (OWNER) where they wait for each other. */
  function link(task: Task, prereqs: readonly string[]): { on: string[]; cycle?: string } {
    const { slug } = task.item;
    const { added, cycles } = depsGraph.add(slug, prereqs);
    if (added.length > 0) {
      const after = depsGraph.prereqs(slug);
      task.item = { ...task.item, after };
      journal.write({ e: "deps", slug, after });
      log(`${slug}: dependencies recorded in graph → ${after.join(", ")}`);
    }
    const on = depsGraph.unresolved(slug, there());
    if (cycles.length === 0) return { on };
    log(`${slug}: dependency cycle rejected (${cycles.join(", ")})`);
    return { on: [...on, OWNER], cycle: `dependency cycle with ${cycles.join(", ")}` };
  }

  /** It waits until the others are merged, or its lead decides how it goes on (OWNER). That costs it no attempt. */
  function setAside(task: Task, on: string[], why = `after ${on.join(", ")}`): void {
    const { slug } = task.item;
    parked.set(slug, { task, on, why });
    journal.write({ e: "parked", slug, on, why });
    tell(slug, { state: "parked", note: why, asks: on.includes(OWNER), after: depsGraph.prereqs(slug) });
    log(`${slug}: set aside until ${on.join(", ")}: ${why}`);
  }

  function take(task: Task, first = false): void {
    const { slug, area, after = [], ...rest } = task.item;
    const others = (rest.backends ?? usableNames).filter((name) => name !== "cpu");
    // The CPU path is merged by itself, as soon as it is right; the other backends go on from there.
    const next: Item | undefined =
      cpuFirst && newItems && rest.kind === "capability" && !rest.continue_branch && others.length > 0 && (rest.backends ?? usableNames).includes("cpu") && !taken.has(`${slug}-${others.join("-")}`)
        ? { ...rest, slug: `${slug}-${others.join("-")}`, area, kind: "backend", title: `${rest.title}: on ${others.join(" and ")}`, backends: others, closes: [], after: [slug] }
        : undefined;
    const one: Task = { ...task, ...touchesOf(task.item), ...(next && { item: { ...task.item, backends: ["cpu"] } }) };
    taken.add(slug);
    if (area) areaOf.set(slug, area);
    journal.write({ e: "queued", item: one.item, round: task.round });
    const { on, cycle } = link(one, after);
    demand.offer(one.item);
    tell(slug, { ...told(one.item, task.round), state: "queued", after: depsGraph.prereqs(slug) });
    if (on.length > 0) setAside(one, on, cycle);
    else if (first) pool.unshift(one);
    else pool.push(one);
    if (next) take({ ...task, item: next });
  }

  /**
   * Files that several items name which nobody has begun: each would put its own branches into the same functions, and
   * every merge would be a conflict. One item per area divides them by capability first; the others wait (run.ts `conflict`).
   */
  function divide(): void {
    if (!newItems) return;
    const waiting = [...pool, ...[...parked.values()].map(({ task }) => task)].filter((task) => !isSplit(task.item) && !task.begun && task.retry === undefined && !task.item.continue_branch);
    const users = new Map<string, Item[]>();
    for (const { item: one, touches } of waiting) for (const file of touches) users.set(file, [...(users.get(file) ?? []), one]);
    const divided = held().flatMap(({ rewrites }) => rewrites);
    const crowded = [...users].filter(([file, its]) => its.length >= splitBefore && gates.overlap([file], divided) === undefined);
    /** Where most of its items are. */
    const home = (its: readonly Item[]) => its.map(({ area }) => area).reduce((best, area) => (its.filter((one) => one.area === area).length > its.filter((one) => one.area === best).length ? area : best));
    for (const [area, files] of Map.groupBy(crowded, ([, its]) => home(its))) {
      const paths = files.map(([file]) => file);
      const its = [...new Set(files.flatMap(([, some]) => some))];
      const slug = ["split", area?.toLowerCase().replace(/[^a-z0-9]+/g, "-"), `w${rounds.census}`].filter(Boolean).join("-");
      if (taken.has(slug)) continue;
      log(`${its.length} waiting items name the same ${paths.length} files: ${slug} divides them first (${paths.join(", ")})`);
      take({ item: {
        slug, area, kind: "refactor", backends: ["cpu"], touches: paths, files: paths.join(", "),
        title: `Give every capability its own place in ${paths.length === 1 ? paths[0] : `${paths.length} files that ${its.length} items are about to change`}`,
        rationale: `${its.length} items wait for this: ${its.map((one) => `${one.slug} (${one.title})`).join("; ")}`,
        acceptance: "Each of the waiting items can be done by adding files of its own, with at most one line in a file that another one edits. Divided by capability, not by function: what belongs to one capability is together behind one interface, the common code calls that interface and names no capability, and lists that every capability adds to are collected from one file per capability. Names that users see, results and speed unchanged.",
      }, round: rounds.census, touches: [], rewrites: [] }, true);
    }
  }

  /** The most attempts any part of the run gave it; an item merged by an earlier part is known only from the record. */
  const attemptsOf = (slug: string) => Math.max(0, ...settled.filter((entry) => entry.slug === slug).map((entry) => entry.note.attempt ?? 0));

  /** The item with that slug, when it ended without a merge: what waits for it would wait for ever. */
  const ended = (slug: string) => {
    const last = settled.findLast((entry) => entry.slug === slug);
    return last !== undefined && ["blocked", "handed_over"].includes(last.outcome) && !there().has(slug) ? last : undefined;
  };

  /** An item that was given up is wanted all the same: it goes on from its kept branch, and what waits for it waits on. */
  function revive(one: Item, { note, wave }: Settled): void {
    const { slug } = one;
    const retry: Retry = { branch: note.branch!, why: `it was given up (${note.why ?? "no reason given"}), and a person asks for it all the same`, attempt: attemptsOf(slug) + 1 };
    const item = { ...one, area: areaOf.get(slug) ?? one.area };
    const task: Task = { item, round: wave, touches: [], rewrites: [], retry, carried: true };
    journal.write({ e: "queued", item, round: wave });
    log(`${slug}: taken up again: it was given up before`);
    pool.unshift(task);
    finish(task, { item, required: [] }, "in_progress", { why: retry.why, branch: retry.branch, attempt: retry.attempt }, retry);
    tell(slug, { state: "queued", note: undefined });
  }

  /** What a person adds while the run goes. */
  function add(items: readonly Item[]): string {
    const once = items.filter(({ slug }) => !taken.has(slug));
    const again = items.filter(({ slug }) => ended(slug)?.note.branch != null);
    const known = items.filter((one) => !once.includes(one) && !again.includes(one)).map(({ slug }) => slug);
    for (const one of once) take({ item: one, round: rounds.census, touches: [], rewrites: [] }, true);
    for (const one of again) revive(one, ended(one.slug)!);
    wake();
    return `${items.length - known.length} items added${known.length > 0 ? `; the run has already: ${known.join(", ")}` : ""}`;
  }

  const decidedOnce = ({ item: { decision }, retry }: Task) => decision !== undefined || retry?.why.includes(DECIDED) === true;
  /** Where its work is, as far as it has any. */
  const keptOf = ({ item, retry }: Task, work?: Work): string | undefined => work?.impl?.branch ?? retry?.branch ?? item.continue_branch;
  const deciding = new Set<string>();
  /** Items set aside that go on only when it is decided how, each once. */
  const undecided = (): string[] => [...parked].flatMap(([slug, { on }]) => (!deciding.has(slug) && on.some((one) => one === OWNER || ended(one) !== undefined) ? [slug] : []));

  const whyGone = ({ slug, outcome, note }: Settled) => `prerequisite ${slug} ended as ${outcome}${note.why ? ` (${note.why})` : ""}`;

  /** Its lead says how an item goes on that waits for a decision. Without an answer it stays set aside, for when the run is carried on. */
  async function decide(slug: string): Promise<void> {
    deciding.add(slug);
    const { task, why, on: before } = parked.get(slug)!;
    const { retry } = task;
    const gone = before.flatMap((one) => ended(one) ?? []).map(whyGone);
    const question = [...new Set([why ?? retry?.why, ...gone])].filter(Boolean).join("; ");
    tell(slug, { state: "parked", note: question, asks: true });
    const kept = keptOf(task);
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
    if (now !== undefined && ruling === null) return log(`${slug}: nobody decided; it stays set aside: ${question}`);
    deciding.delete(slug);
    if (now === undefined || ruling === null) return;
    const { decision, text } = ruling;
    tell(slug, { decision: text });
    if (decision !== "go_on") {
      parked.delete(slug);
      const work: Work = { item: task.item, required: [], impl: retry && { status: "blocked", summary: question, branch: retry.branch, worktree_path: retry.worktree } };
      return finish(task, work, "blocked", { why: `${question} (given up: ${text})`, branch: kept ?? null });
    }
    // What ended without a merge is waited for no longer.
    const without = [...new Set([...now.on, ...depsGraph.prereqs(slug)])].filter((one) => ended(one) !== undefined);
    journal.write({ e: "decided", slug, text, without });
    depsGraph.drop(slug, without);
    const item = { ...now.task.item, ...(retry === undefined && { decision: text }), after: now.task.item.after?.filter((one) => !without.includes(one)) };
    const on = now.on.filter((one) => one !== OWNER && !without.includes(one));
    // It was asked for, so it is also done when no census is left.
    parked.set(slug, { task: { ...now.task, item, carried: true, retry: retry && decided(retry, text) }, on });
    // Answered: what it may still wait for is another item.
    tell(slug, { asks: false, ...(on.length > 0 && { note: `after ${on.join(", ")}` }), after: depsGraph.prereqs(slug) });
    unpark();
  }

  /** Another run has it: this one leaves it alone, and with it what only this one would have done after it. */
  function leave(task: Task): void {
    const { slug } = task.item;
    const kept = keptOf(task);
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

  /** Its lead has other workers do parts of it first: they are items like any other, and it does what they leave. Returns those it still waits for. */
  function split(task: Task, parts: NonNullable<Ruling["parts"]>): string[] {
    const { kind, area, backends } = task.item;
    for (const part of parts.filter(({ slug }) => !taken.has(slug))) take({ item: { ...part, kind, area, backends }, round: task.round, touches: [], rewrites: [], carried: true }, true);
    return parts.length > 0 ? link(task, parts.map(({ slug }) => slug)).on : [];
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
    const pass = { at: -1 };
    let work: Work = { item: task.item, required, pass, builds: builds || undefined, retry: task.retry, handover: task.retry?.handover };
    try {
      // Its lead hands it over, whole or in parts, all that begin at the same moment in one turn.
      const claim = stepKey(slug, undefined, "claim");
      const fresh = task.retry === undefined && task.item.continue_branch === undefined;
      const order = fresh
        ? await leads.ask(task.item, { kind: "claim", key: claim, pass, text: `${slug} (${task.item.kind}): ${JSON.stringify(task.item)}. Backends: ${required.join(", ")}.${builds === "" ? "" : ` The worker is told what it builds on: ${builds.replace(/\s+/g, " ")}`}` })
        : (journal.answer(claim)?.value as Ruling | undefined);
      if (fresh && order?.decision === "give_up" && !decidedOnce(task)) {
        writing.delete(slug);
        return finish(task, work, "blocked", { why: `its lead did not take it on: ${order.text}`, branch: null });
      }
      const on = fresh ? split(task, order?.parts ?? []) : [];
      if (on.length > 0) {
        writing.delete(slug);
        claims.delete(slug);
        return setAside({ ...task, carried: true }, on, `after its parts: ${on.join(", ")}`);
      }
      work.order = order ?? undefined;
      for (const step of item.write) {
        work = await step(work);
        await followDiff(task, work);
      }
    } catch (error) {
      signal.throwIfAborted();
      work = { ...work, crashed: firstLine(error) };
    }
    writing.delete(slug);
    // No fault of the item: it waits as it was.
    if (state.halt === "fatal_env") {
      claims.delete(slug);
      pool.unshift({ ...task, begun: true });
      return;
    }
    settle(task, work);
  }

  /** The census said which files an item edits; its branch says which it did. */
  async function followDiff(task: Task, work: Work): Promise<void> {
    if (!work.impl?.branch) return;
    const mine = claims.get(task.item.slug)!;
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
    if (fault === undefined && !review) return "review: failed";
    const held = [fault, ...open.map(({ kind, title, where, evidence }) => `[${kind}] ${title} (${where}): ${evidence}`)].filter(Boolean);
    if (held.length > 0) return `${fault === undefined ? "review: " : ""}${held.join("; ")}${rounded(work)}`;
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
      const { on, cycle } = link(task, lacks);
      demand.syncDeps(task.item, `Depends on prerequisite(s): ${lacks.join(", ")}`);
      claims.delete(slug);
      return setAside(task, on, cycle ?? `after ${on.join(", ")}: ${work.impl!.summary}`);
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
    if (!keptOf(task, work)) {
      claims.delete(slug);
      if (!decidedOnce(task)) return setAside(task, [OWNER], why);
      return finish(task, work, "blocked", { why, branch: null });
    }
    spawn(rescue(task, work, why));
  }

  /** The lead's word on a branch. Meanwhile the item holds no place. */
  async function ruled(task: Task, { pass }: Work, kind: "merge" | "stuck", text: string): Promise<Ruling | null> {
    const { slug } = task.item;
    approving.set(slug, task);
    try {
      return await leads.ask(task.item, { kind, key: stepKey(slug, task.retry, kind), pass, text });
    } catch (error) {
      if (state.halt === "fatal_env") pool.unshift({ ...task, begun: true });
      throw error;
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
    const hold = gates.holdReason(task.item, work.required, work.impl!, review);
    const ruling = await ruled(task, work, "merge", `${about(task, work)}The worker: ${work.impl!.summary}. The reviewer: ${review.summary}. Accuracy: ${done.accuracy}. Speed: ${done.speed}. Evidence: ${done.evidence.join(", ") || "none"}. HELD AGAINST IT: ${hold ?? "nothing"}.`);
    if (ruling === null) return finish(task, work, "handed_over", { ...done, why: "it passed, and its lead gave no answer" });
    if (ruling.decision === "accept") return approve(task, work, { ...done, ...(hold !== undefined && { why: hold, decision: ruling.text }) });
    if (ruling.decision === "go_on") return giveBack(task, work, `its lead sent it back: ${ruling.text}`, true);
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
    const ruling = await ruled(task, work, "stuck", `${about(task, work)}${same}WHAT IS WRONG STILL: ${why}. ${work.mended ? `The worker said last: ${work.mended}. ` : ""}${sound ? "Its tests pass, so it can be accepted." : "It cannot be accepted: a test or a check fails."}${last ? " It has no further attempt." : ""}`);
    if (ruling === null) return giveBack(task, work, why);
    if (ruling.decision === "accept" && sound) return approve(task, work, { ...doneOf(task, work), why, decision: ruling.text });
    if (ruling.decision === "go_on" && !last) return giveBack(task, work, `${why}. ITS LEAD: ${ruling.text}`, true);
    finish(task, work, "blocked", { why: `${why} (given up: ${ruling.text})`, branch: keptOf(task, work) });
  }

  /** Verified, and nothing is held against it any more: it waits for its merge. */
  function approve(task: Task, work: Work, done: Done): void {
    const { slug } = task.item;
    tell(slug, { state: "green", note: done.speed, ...judged(work) });
    journal.write({ e: "verified", slug, fp: verifyFp, done, targetHead: run.trunk === undefined ? state.head : undefined });
    mergeQueue.push({ task, work, done });
  }

  const judged = ({ speed }: Work) => ({ ...(speed?.speeds && { speeds: speed.speeds }), ...(speed?.needs && { needs: speed.needs }) });

  /** What the merge step and the ledger are told about it. */
  function doneOf(task: Task, work: Work): Done {
    return {
      closes: task.item.closes ?? [],
      repairs: work.repairs,
      evidence: (work.impl!.evidence ?? []).map((entry) => entry.path).filter(Boolean),
      slug: task.item.slug,
      kind: task.item.kind,
      branch: work.impl!.branch,
      worktree: work.impl!.worktree_path,
      handover: work.handover,
      verified_commit: /^[0-9a-f]{7,40}$/i.test(work.checked ?? "") ? work.checked : undefined,
      backends: work.required,
      speed: work.speed?.note ?? "not judged",
      accuracy: gates.accuracyVerdict(work.required, work.review!).note || "exact",
    };
  }

  /** What must be merged or decided before another attempt can change anything. */
  function waitsFor(task: Task, work: Work): string[] {
    if (!work.impl?.branch) return [];
    const named = [work.impl, work.review].flatMap((step) => (step && !green(step) ? (step.waits_for ?? []) : []));
    return [...new Set(named)].filter((slug) => slug !== task.item.slug && !there().has(slug));
  }

  /** The item with what it needs to go on: its kept branch, why it stopped, and the conversations it goes on in. */
  function onward(task: Task, work: Work, retry: Retry, carried = false): Task & { retry: Retry } {
    const { worktree, author, reviewer } = task.retry ?? {};
    return { ...task, retry: { ...retry, worktree: work.impl?.worktree_path ?? worktree, author: work.author ?? author, reviewer: work.reviewer ?? reviewer, handover: work.handover }, silent: 0, carried };
  }

  /** Sets an item with a branch aside until what it waits for is merged or decided. It was no attempt, and it keeps no file from the item it waits for. */
  function park(task: Task, work: Work, why: string, waits: string[]): void {
    const prereqs = waits.filter((one) => one !== OWNER);
    const { on, cycle } = link(task, prereqs);
    if (prereqs.length > 0) demand.syncDeps(task.item, `Depends on prerequisite(s): ${prereqs.join(", ")}`);
    if (waits.includes(OWNER) && cycle === undefined) on.push(OWNER);
    const reason = cycle === undefined ? why : `${why} (${cycle})`;
    const branch = work.impl!.branch!;
    const next = onward(task, work, { branch, why: reason, attempt: task.retry?.attempt ?? 0, waited: (task.retry?.waited ?? 0) + 1 });
    finish(task, work, "in_progress", { why: reason, branch, waits_for: on }, next.retry);
    setAside(next, on, reason);
    claims.delete(task.item.slug);
  }

  /** Take up the items that waited only for what is merged now. */
  function unpark(): void {
    const merged = there();
    for (const [slug, held] of parked) {
      const { task } = held;
      const on = [...new Set([...held.on.filter((one) => one === OWNER || !merged.has(one)), ...depsGraph.unresolved(slug, merged)])];
      if (on.length > 0) {
        if (on.length === held.on.length) continue;
        parked.set(slug, { ...held, on });
        const asks = on.includes(OWNER);
        tell(slug, { state: "parked", ...(!asks && { note: `after ${on.join(", ")}` }), asks });
        continue;
      }
      parked.delete(slug);
      if (task.retry === undefined) pool.push(task);
      else pool.unshift(task);
      tell(slug, { state: "queued", note: undefined, asks: false });
      log(`${slug}: goes on${held.on.length > 0 ? `, ${held.on.join(", ")} merged` : ""}`);
    }
  }

  /** A step got no answer. That costs the item no attempt: its finished steps are kept, and it goes on at this one. */
  function again(task: Task, work: Work, step: string): void {
    const silent = (task.silent ?? 0) + 1;
    if (silent >= SILENT_ATTEMPTS && calls.silent < Math.max(agents, 4)) return finish(task, work, "blocked", { why: `no agent answered at ${step}, ${silent} times`, branch: keptOf(task, work) });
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
    const attempt = (task.retry?.attempt ?? attemptsOf(slug)) + 1;
    const kept = keptOf(task, work);
    // Work left on a kept branch is unfinished, not blocked: it goes on, up to max_item_attempts.
    if (!kept || attempt >= maxItemAttempts) {
      const reason = kept && attempt > 1 ? `${why} (gave up after ${attempt} attempts)` : why;
      log(`${slug}: ${reason}`);
      return finish(task, work, "blocked", { why: reason, branch: kept });
    }
    const next = onward(task, work, { branch: kept, why, attempt, reverted }, carried);
    log(`${slug}: ${resting(next) ? "left for the next run, no census is to come" : `continues next (attempt ${attempt + 1}/${maxItemAttempts})`}: ${why}`);
    pool.unshift(next);
    finish(task, work, "in_progress", { why, branch: kept, attempt }, next.retry);
  }

  function finish(task: Task, work: Work, outcome: Outcome, note: Settled["note"], retry?: Retry): void {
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
    tell(slug, { state: stateOf(entry), note: note.why ?? note.speed, asks: note.waits_for?.includes(OWNER) ?? false, redo: retry && (work.speed?.ok === false && work.fault === undefined ? "slow" : "failed"), ...judged(work) });
    if (outcome === "in_progress") demand.settle(task.item, { state: "claimed", note: `taken up again: ${note.why ?? ""}` });
    else demand.settle(task.item, { state: outcome, note: [note.why ?? note.speed, note.branch && `branch ${note.branch}`].filter(Boolean).join("; "), commit: note.merge });
    journal.write({ e: "settled", settled: entry, retry, on: note.waits_for });
    if (outcome === "merged") unpark();
    else if (outcome !== "in_progress") {
      // What waits for it would wait for ever. Those further down wait for these, and hear of it when one of them ends.
      for (const waiting of depsGraph.dependents(slug).flatMap((one) => parked.get(one) ?? [])) {
        if (waiting.on.includes(OWNER)) continue;
        setAside(waiting.task, [...waiting.on, OWNER], whyGone(entry));
        demand.syncDeps(waiting.task.item, whyGone(entry));
      }
    }
  }

  return { take, divide, add, setAside, undecided, decide, writeTask, settle, giveBack, finish, unpark };
}
