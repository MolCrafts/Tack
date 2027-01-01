/**
 * Merging by program, testing afterwards. Finished branches are combined two by
 * two as they come, all pairs at once and without a check; an agent settles a
 * conflict on the spot while the others go on. What came of it is one piece: it
 * goes into the target branch after one quick check, and what that finds is
 * mended on the piece, so no item is written again for a merge. The complete
 * suites follow on the target branch, and what breaks them is taken out again.
 */
import type { MergeStep } from "../facts.js";
import { firstLine, LONGEST_PAUSE } from "./calls.js";
import type { Lastly } from "./lastly.js";
import type { Lifecycle } from "./lifecycle.js";
import { type Landings, unlessFatal } from "./merged.js";
import { type Breaker, MERGE_TRIES, type Piece, type Queued, type Run } from "./run.js";
import type { Direct, Landing, Ran, Trunk } from "./trunk.js";
import type { Culprits, Item, Settling, Task } from "./types.js";

/** Between two looks at whether git would move the target branch now. */
const LOOK = 30_000;
/** How long the last branches wait for a target branch that git does not move, before the run ends without them. */
const REFUSED_FOR = 45 * 60_000;
/** Complete suites that fail on one commit without anybody being found who broke it, before they wait for the next merge. */
const RED_TRIES = 3;
/** How often one piece is mended before its branches go in one at a time: a large one has more than one fault. */
const MENDS = 8;
/** The complete suites have become slow when they take this many times what they took at first, and minutes more. */
const SLOWER = { times: 1.5, minutes: 5 };

export type Merging = ReturnType<typeof merging>;

export function merging(run: Run, { take, giveBack }: Lifecycle, { round, land, movedOn, takenOut }: Landings, { owed, keepOwed, finishItems }: Lastly) {
  const { state, settings, past, branch, gates, journal, repository, office, signal, log, fact, tell, spawn, item, writing, mergeQueue, reconciling, breakers, knownRed, untested, clashes, settled, taken, rounds, held, inHand, inFlight, wait, wake } = run;
  const { newItems, splitAfter } = settings;

  /** The last red suites led to a test of a newer commit, not to a search. */
  let retested = false;
  /** Who broke the branch, when somebody changed it during the search: used if the same tests still fail there. */
  let found: { failing: string[]; answer: Culprits } | undefined;
  /** Where the target branch was when this part of the run began. */
  const began = state.head!;
  let suiteMinutes = { first: past.suiteMinutes, said: 0 };

  /** Says once what others committed to the target branch themselves: nothing here has checked it. */
  async function lookOutside(own: Trunk): Promise<void> {
    const fresh = (await own.direct(began)).filter(({ commit }) => !state.outside.some((one) => one.commit === commit));
    if (fresh.length === 0) return;
    state.outside.push(...fresh);
    fact({ fact: "outside", commits: fresh });
    log(`${branch}: ${fresh.length} commits that this run did not make: ${named(fresh)}`);
  }
  const named = (commits: readonly Direct[]) => `${commits.slice(0, 5).map(({ commit, author, subject }) => `${commit.slice(0, 9)} (${author}: ${subject})`).join(", ")}${commits.length > 5 ? ` and ${commits.length - 5} more` : ""}`;

  /** What was combined so far: each piece once. */
  const pieces = (): Piece[] => [...new Set(mergeQueue.flatMap(({ piece }) => piece ?? []))];
  const inPiece = (piece: Piece) => mergeQueue.filter((entry) => entry.piece === piece);
  const slugsOf = (entries: readonly Queued[]) => entries.map(({ done }) => done.slug);
  const names = (entries: readonly Queued[]) => slugsOf(entries).join(", ");
  /** What the panel shows of them on their way in. Without a state: how long they wait for the merge counts from when they were green. */
  const said = (entries: readonly Queued[], merge: MergeStep, note: string) => {
    for (const { done } of entries) tell(done.slug, { merge, note });
  };
  const beside = (entries: readonly Queued[]) => (entries.length > 1 ? ` with ${entries.length - 1} others` : "");
  const drop = (entry: Queued) => void mergeQueue.splice(mergeQueue.indexOf(entry), 1);

  /** Whether something waits to be combined, and whether something combined waits to go in. */
  const joinable = () => mergeQueue.some(({ piece }) => piece === undefined) || pieces().filter(({ alone }) => !alone).length > 1;
  const landable = () => breakers.length > 0 || (mergeQueue.length > 0 && !joinable());

  /** Every new branch onto the target branch, then two by two until one piece is left: git alone, no check. What conflicts is settled beside it. */
  async function joinRound(own: Trunk): Promise<void> {
    state.joining = true;
    try {
      const at = await own.head();
      state.head = at;
      const all = [...mergeQueue];
      said(all, "combining", `is being combined${beside(all)}`);
      const fresh = await Promise.all(mergeQueue.filter(({ piece }) => piece === undefined).map(async (entry) => {
        if (await repository.contains(at, entry.done.branch!)) return void (drop(entry), await arrived(own, entry, rounds.merge));
        if (await movedOn(entry)) return void drop(entry);
        const piece = await unite(own, [entry], at, entry.done.branch!, `Merge branch '${entry.done.branch}' into ${branch}`, entry);
        if (piece !== undefined) entry.merge = piece.commit;
      }));
      let level = pieces().filter(({ alone, apart }) => !alone && !apart);
      if (fresh.length + level.length > 1) log(`${mergeQueue.length} branches are combined two by two`);
      while (level.length > 1) {
        const pairs = level.flatMap((left, i) => (i % 2 === 0 ? [[left, level[i + 1]] as const] : []));
        level = await Promise.all(pairs.map(([left, right]) => (right === undefined ? left : pair(own, left, right))));
      }
      // One after another onto the whole: those that conflict stay behind, and the rest is in it.
      let [whole] = level;
      for (const piece of pieces().filter(({ apart }) => apart)) whole = whole === undefined ? piece : await pair(own, whole, piece);
      for (const piece of pieces()) said(inPiece(piece), "ready", `combined${beside(inPiece(piece))}: next into ${branch}`);
    } finally {
      state.joining = false;
      wake();
    }
  }

  /** Two pieces become one. When they conflict the larger goes on as it is, and the smaller is settled onto it beside the others. */
  async function pair(own: Trunk, left: Piece, right: Piece): Promise<Piece> {
    const [more, fewer] = inPiece(right).length > inPiece(left).length ? [right, left] : [left, right];
    const [most, rest] = [inPiece(more), inPiece(fewer)];
    const message = `Merge ${names(rest)} with ${names(most)}`;
    const commit = await own.combine(more.commit, fewer.commit, message);
    if (commit !== undefined) return together([...most, ...rest], { commit, tries: Math.max(more.tries, fewer.tries), mended: Math.max(more.mended ?? 0, fewer.mended ?? 0) });
    spawn(settleMerge(own, rest, fewer, more.commit, fewer.commit, message));
    return more;
  }

  function together(entries: readonly Queued[], piece: Piece): Piece {
    for (const entry of entries) entry.piece = piece;
    return piece;
  }

  /** These come onto the target branch as one piece. Undefined when they conflict with it: that is settled beside the others. */
  async function unite(own: Trunk, entries: readonly Queued[], left: string, right: string, message: string, { tries = 0, mended, apart, alone }: Partial<Omit<Piece, "commit">>): Promise<Piece | undefined> {
    const commit = await own.combine(left, right, message);
    if (commit === undefined) return void spawn(settleMerge(own, entries, { tries, mended, apart, alone }, left, right, message));
    return together(entries, { commit, tries, mended, apart, alone });
  }

  /** One check of the piece, then the target branch takes all of it. */
  function landRound(own: Trunk): Promise<void> {
    const piece = pieces()[0];
    const batch = piece === undefined ? [] : inPiece(piece);
    return round(batch, async (number) => {
      await lookOutside(own);
      // Taken out first: what goes in now is checked without them.
      while (breakers.length > 0) {
        if (!(await takeOut(own, breakers[0]!))) return void mergeQueue.unshift(...batch);
        breakers.shift();
      }
      if (piece === undefined) return;
      const at = await own.head();
      state.head = at;
      let whole = piece;
      if (!(await repository.contains(piece.commit, at))) {
        const made = await unite(own, batch, at, piece.commit, `Merge ${names(batch)} into ${branch}`, piece);
        if (made === undefined) return;
        whole = made;
      }
      said(batch, "checking", `the check runs${batch.length > 1 ? `, once for ${batch.length} branches` : ""}, then into ${branch}`);
      await own.stand(whole.commit);
      const ran = await own.check();
      signal.throwIfAborted();
      if (!ran.ok) {
        log(`merge round ${number}: the quick check fails for ${names(batch)}: ${firstLine(ran.output)}`);
        if ((whole.mended ?? 0) < MENDS) return void spawn(mendPiece(own, batch, whole, ran));
        // Several agents mended it and it still fails.
        for (const entry of batch) reconciling.set(entry.done.slug, entry);
        again(batch, MERGE_TRIES, firstLine(ran.output), "alone");
        return void mergeQueue.push(...batch.filter(({ done }) => reconciling.delete(done.slug)));
      }
      const moved = landing(own, await own.land());
      state.head = await own.head();
      if (!moved) return void mergeQueue.unshift(...batch);
      for (const entry of batch) {
        const one: Queued = { ...entry, done: { ...entry.done, merge: entry.merge }, piece: undefined };
        untested.set(one.done.slug, one);
        land(one, number);
      }
    });
  }

  /** Git settles what it knows or may join; an agent settles the rest where git stopped, and what it leaves is their piece. */
  function settleMerge(own: Trunk, entries: readonly Queued[], piece: Omit<Piece, "commit">, left: string, right: string, message: string): Promise<void> {
    return byAgent(entries, piece, piece, "conflict", "its merge conflicts", async () => {
      const result = await own.open(left, right, message);
      if ("commit" in result) {
        const how = result.joined.length > 0 ? `both sides only added to ${result.joined.join(", ")}: both kept` : "git knows this conflict: settled as before";
        return { answer: { status: "green", summary: how }, commit: result.commit };
      }
      const { dir, files, output } = result;
      count(result.standing);
      const found = files.length > 0 ? `git merge conflicts in ${files.join(", ")}` : `git merge failed: ${output}`;
      log(`${names(entries)}: ${firstLine(found)}: an agent settles it`);
      said(entries, "conflict", `an agent settles the conflict in ${files.join(", ") || "its merge"}`);
      const answer = await unlessFatal(office.settleMerge({ slugs: slugsOf(entries), dir, found, turn: piece.tries }));
      return { answer, commit: await own.seal(dir, message, files, [left, right]) };
    });
  }

  /** The quick check fails on this piece: an agent mends it there. */
  function mendPiece(own: Trunk, entries: readonly Queued[], piece: Piece, ran: Ran): Promise<void> {
    return byAgent(entries, piece, { ...piece, mended: (piece.mended ?? 0) + 1 }, "mending", `an agent mends what the check found: ${firstLine(ran.output)}`, async () => {
      const dir = await own.bench(piece.commit);
      const answer = await unlessFatal(office.mendMerge({ slugs: slugsOf(entries), dir, output: ran.output, turn: piece.tries }));
      return { answer, commit: await own.seal(dir, `Mend what the merge of ${names(entries)} broke`, [], [piece.commit]) };
    });
  }

  /** These are being settled or mended beside the others. They come back as one piece, or as they were when nobody got there. */
  async function byAgent(entries: readonly Queued[], { tries }: Omit<Piece, "commit">, after: Omit<Piece, "commit">, step: MergeStep, note: string, work: () => Promise<{ answer: Settling | null | undefined; commit?: string }>): Promise<void> {
    for (const entry of entries) {
      if (mergeQueue.includes(entry)) drop(entry);
      reconciling.set(entry.done.slug, entry);
    }
    said(entries, step, note);
    try {
      // What goes wrong with one merge holds up no other.
      const { answer, commit, failed } = await work().then((done) => ({ ...done, failed: undefined }), (error: unknown) => {
        signal.throwIfAborted();
        return { answer: null, commit: undefined, failed: firstLine(error) };
      });
      if (answer?.status === "green" && commit !== undefined) {
        log(`${names(entries)}: merge settled: ${firstLine(answer.summary)}`);
        // Not on the target branch before: this commit is its merge.
        for (const entry of entries) if (entry.piece === undefined) entry.merge = commit;
        together(entries, { ...after, commit, tries: 0 });
      } else if (answer !== undefined) again(entries, tries + 1, firstLine(answer?.summary ?? failed ?? "no answer"), step === "conflict" ? "apart" : "alone");
    } finally {
      for (const entry of entries) if (reconciling.delete(entry.done.slug)) mergeQueue.push(entry);
      wake();
    }
  }

  /** It is not settled: another agent tries, then each of them goes by itself, and only one that fails so as well goes back to its author. */
  function again(entries: readonly Queued[], tries: number, why: string, split: "apart" | "alone"): void {
    log(`${names(entries)}: the merge is not settled (${tries}/${MERGE_TRIES}): ${why}`);
    const [only, ...more] = entries;
    if (tries < MERGE_TRIES) for (const entry of entries) Object.assign(entry.piece ?? entry, { tries });
    else if (more.length > 0) for (const entry of entries) Object.assign(entry, { piece: undefined, merge: undefined, tries: 0, [split]: true });
    else {
      reconciling.delete(only!.done.slug);
      giveBack(only!.task, only!.work, `${MERGE_TRIES} agents did not settle its merge: ${why}`);
    }
  }

  /** What became of moving the target branch; when it was not moved, whether merging pauses. */
  function landing(own: Trunk, result: Landing): boolean {
    if (result === "landed") {
      state.refusal = undefined;
      state.moves = 0;
      return true;
    }
    if (result === "moved") {
      state.moves += 1;
      log(`${branch} moved during the check: merged again`);
      if (state.moves >= MERGE_TRIES) spawn(pauseMerges(own, `it moved during each of the last ${state.moves} checks`));
    } else spawn(pauseMerges(own, `git does not move it: ${result.refused}`));
    return false;
  }

  /** Nothing is merged until the target branch or its checkout changed, or a while has passed. No agent can help here. */
  async function pauseMerges(own: Trunk, why: string): Promise<void> {
    const before = state.refusal;
    const now = { why, waited: before?.waited ?? 0, due: false };
    state.refusal = now;
    state.moves = 0;
    if (before?.why !== why) log(`${branch} takes no merge: ${why}. What is green waits; it is tried again when the checkout of ${branch} changes, and every ${LONGEST_PAUSE / 60_000} minutes`);
    const seen = await own.state();
    for (const { done } of [...state.merging, ...mergeQueue]) tell(done.slug, { state: "green", note: `waits for its merge: ${branch}: ${why}` });
    for (let waited = 0; waited < LONGEST_PAUSE; waited += LOOK) {
      await wait(LOOK);
      now.waited += LOOK;
      if ((await own.state()) !== seen) break;
    }
    now.due = true;
    if (now.waited >= REFUSED_FOR && inFlight() === 0 && reconciling.size === 0) {
      state.gaveUp = true;
      state.halt ??= "merge_refused";
    }
  }

  /** The target branch had this branch before it was merged now: git knows by which merge, and whether that was undone. */
  async function arrived(own: Trunk, entry: Queued, round: number): Promise<void> {
    const { task, work, done } = entry;
    const merge = await own.mergeOf(done.branch!);
    const undone = merge && (await own.undone(merge));
    if (undone) return giveBack(task, work, takenOut("it was taken out of the target branch, and nothing was changed since", undone), true, true);
    // Its author, or who repaired it, committed nothing after the merge that is known to be wrong.
    const known = merge === undefined || settled.some((one) => one.slug === done.slug && one.outcome === "merged" && one.note.merge === merge);
    if (known && (task.retry?.reverted || entry.mends)) return giveBack(task, work, "its merge broke the target branch, and nothing was changed since", true, true);
    // Cut off between the merge and its record: it is in, and the suites have not seen it.
    const one = merge === undefined ? entry : { ...entry, done: { ...done, merge } };
    if (merge !== undefined && !(state.greenAt !== undefined && (await repository.contains(state.greenAt, merge)))) {
      untested.set(done.slug, one);
      // The suites may have failed on it while nobody knew that it was in there.
      if (state.passed === false) {
        state.tested = undefined;
        state.reds = 0;
      }
    }
    land(one, round);
  }

  /** Files that conflict again and again hold everybody up: over the limit, splitting one becomes the next item. */
  function count(files: readonly string[]): void {
    if (files.length > 0) journal.write({ e: "clash", files: [...files] });
    // A branch that began before a file was divided conflicts with that once: no reason to divide it again.
    const divided = held().flatMap(({ rewrites }) => rewrites);
    for (const file of files) {
      if (gates.overlap([file], divided) !== undefined) continue;
      clashes[file] = (clashes[file] ?? 0) + 1;
      const slug = `split-${file.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      if (clashes[file] < splitAfter || gates.claimOf([file]).length === 0) continue;
      next(`${file} was in conflict ${clashes[file]} times: it is split`, { slug, title: `Split ${file} by what each part does`, rationale: `branches conflicted in it ${clashes[file]} times`, files: file, acceptance: `${file} is several files, one per capability or responsibility, so that new work adds a file instead of editing this one; names, interfaces, results and speed unchanged; code is moved, not rewritten` });
    }
  }

  /** An item that the run gives itself, once, where it may. */
  function next(why: string, item: Pick<Item, "slug" | "title" | "rationale" | "files" | "acceptance">): void {
    if (!newItems || taken.has(item.slug)) return;
    log(why);
    take({ item: { kind: "refactor", backends: ["cpu"], ...item }, round: rounds.census, touches: [], rewrites: [] }, true);
  }

  /** Verified as an agent has just left its branch; where the agent names no commit, git does. */
  const asLeft = async (done: Queued["done"], sha = "") => ({ ...done, verified_commit: /^[0-9a-f]{7,40}$/i.test(sha) ? sha : await repository.head(done.branch!) });

  /** Its merge broke the target branch and stays in: an agent repairs that at once, beside everything else, and the rest of the item waits. */
  async function mend(entry: Queued, reason: string, tests: readonly string[]): Promise<void> {
    const { task, work, done } = entry;
    writing.set(done.slug, task);
    tell(done.slug, { state: "writing", note: `repairs ${branch}: ${reason}` });
    const answer = await item.mend(work, reason, tests, done.merge!).finally(() => {
      writing.delete(done.slug);
      wake();
    });
    if (answer?.status !== "green") return giveBack(task, work, `it was merged and the complete suites failed on ${branch}: ${reason}. It is still in ${branch}: merge ${branch} into the branch and repair the fault there.${answer ? ` An agent tried: ${answer.summary}` : ""}`, true, true);
    const nextDone = await asLeft(done, answer.head_sha);
    log(`${done.slug}: ${branch} is repaired, to be merged first: ${answer.why}`);
    tell(done.slug, { state: "green", note: `repairs ${branch}` });
    mergeQueue.push({ task, work, done: nextDone, mends: answer.rerun === "all" ? { again: `${answer.summary} (${answer.why})` } : {} });
  }

  /** The complete suites on the target branch's newest commit; merges go on meanwhile. */
  async function suiteRound(own: Trunk): Promise<void> {
    state.testing = true;
    try {
      const commit = await own.head();
      const before = Object.fromEntries(knownRed);
      const from = Date.now();
      await lookOutside(own);
      const ran = await own.test(commit);
      signal.throwIfAborted();
      const minutes = Math.round((Date.now() - from) / 60_000);
      // What went in after this commit was taken is neither proven nor to blame.
      const tested: Queued[] = [];
      for (const entry of [...untested.values()]) if (await repository.contains(commit, entry.done.merge!)) tested.push(entry);
      state.tested = commit;
      state.passed = ran.ok;
      fact({ fact: "suite", commit, ok: ran.ok, minutes });
      log(`complete suites ${ran.ok ? "passed" : "FAILED"} at ${branch} ${commit.slice(0, 9)} after ${minutes} min: ${ran.ok ? `${tested.length} more merges are proven` : firstLine(ran.output)}`);
      if (ran.ok) proven(commit, minutes, tested);
      else await blame(own, commit, ran, tested, before);
    } finally {
      state.testing = false;
      wake();
    }
  }

  function proven(commit: string, minutes: number, tested: readonly Queued[]): void {
    state.greenAt = commit;
    state.reds = 0;
    found = undefined;
    journal.write({ e: "suite", commit, ok: true, reds: 0, minutes });
    const { first = minutes, said } = suiteMinutes;
    const slow = minutes >= first + SLOWER.minutes && minutes >= Math.max(first, said) * SLOWER.times;
    suiteMinutes = { first, said: slow ? minutes : said };
    if (slow) log(`the complete suites take ${minutes} min, ${first} at first: every merge waits that much longer for its proof; look at which tests grew and whether they run in parallel`);
    knownRed.clear();
    for (const { done, task, work } of tested) {
      const { slug, branch: its } = done;
      untested.delete(slug);
      // Now nobody needs its branch or its build any more.
      if (!inHand(slug)) owed.set(slug, { slug, branch: its, worktree: work.impl?.worktree_path ?? task.retry?.worktree, merged: true });
    }
    keepOwed();
    spawn(finishItems("suite-green"));
  }

  /** Finds out which of the merges in this commit broke it. `before`: what was known to fail when its test began. */
  async function blame(own: Trunk, commit: string, ran: Ran, tested: readonly Queued[], before: Record<string, readonly string[]>): Promise<void> {
    const red = (reds: number, onlyKnown: boolean) => {
      state.reds = reds;
      journal.write({ e: "suite", commit, ok: false, reds, onlyKnown });
    };
    // When the branch moved during the test, what was repaired since is in no commit but the newer one.
    const known = (await own.head()) === commit ? Object.fromEntries(knownRed) : before;
    const fresh = ran.failing?.filter((name) => !Object.values(known).flat().includes(name));
    if (fresh?.length === 0) {
      log(`${branch} fails only what is known, broken by ${Object.keys(known).join(", ")}: nobody looks for it again`);
      return red(state.reds, true);
    }
    // Somebody may have repaired it there meanwhile: the newer commit is tested before anybody looks for who broke this one.
    // Once: who commits there all the time must not keep the search from starting.
    const once = !retested && tested.length > 0;
    const repaired = async (): Promise<boolean> => {
      const since = once ? await own.direct(commit) : [];
      retested = since.length > 0;
      if (!retested) return false;
      state.head = await own.head();
      log(`${branch} was changed directly since ${commit.slice(0, 9)}: tested again first (${named(since)})`);
      return true;
    };
    if (await repaired()) return;
    const kept = found?.failing.every((name) => fresh?.includes(name)) ? found : undefined;
    found = undefined;
    // With none of ours in there no agent can find who broke it, and looking would hold up the next test.
    const answer = tested.length === 0 ? null : kept !== undefined ? kept.answer : await office.culprits({ commit, green: state.greenAt, output: ran.output, failing: ran.failing ?? [], known, tree: await own.suiteTree(), merged: tested.map(({ done }) => ({ slug: done.slug, merge: done.merge!, branch: done.branch! })) });
    // The search takes a while: a merge is not taken out for what somebody has repaired since.
    if (await repaired()) {
      if (answer !== null && fresh !== undefined) found = { failing: fresh, answer };
      return;
    }
    const broken = kept?.failing ?? fresh;
    const others = state.outside.length > 0 ? `; others committed there: ${named(state.outside)}` : "";
    log(`${branch} is red: ${tested.length === 0 ? `nothing that this run merged is in it${others}` : (answer?.summary ?? "nobody could say why")}`);
    const guilty = (answer?.culprits ?? []).filter(({ slug }) => untested.has(slug) && tested.some(({ done }) => done.slug === slug));
    for (const { slug, why: reason, tests } of guilty) breakers.push({ entry: untested.get(slug)!, why: reason, tests: (guilty.length === 1 ? broken : broken?.filter((name) => tests?.includes(name))) ?? [] });
    red(guilty.length > 0 ? 0 : state.reds + 1, false);
    // Nobody broke it: the same commit once more, before it waits for the next merge.
    if (guilty.length === 0 && state.reds < RED_TRIES) state.tested = undefined;
    // What fails besides the answer that was kept is looked into next.
    if (kept !== undefined && fresh?.some((name) => !kept.failing.includes(name))) state.tested = undefined;
  }

  /** Take one merge out of the target branch, and give the item back to its author. False when git did not move the branch: it is tried again. */
  async function takeOut(own: Trunk, { entry, why: reason, tests }: Breaker): Promise<boolean> {
    const { task, work, done } = entry;
    const stuck = await own.revert(done.merge!);
    if (stuck !== undefined && stuck.files.length === 0) return landing(own, { refused: stuck.output });
    if (stuck === undefined && !landing(own, await own.land())) return false;
    state.head = await own.head();
    untested.delete(done.slug);
    if (stuck === undefined) {
      log(`${done.slug}: taken out of ${branch} again: ${reason}`);
      giveBack(task, work, takenOut(`it was merged and the complete suites failed on ${branch}: ${reason}`, (await own.undone(done.merge!)) ?? state.head), true, true);
      return true;
    }
    // It stays red until this item is repaired: nobody has to find that out again.
    if (tests.length > 0) {
      knownRed.set(done.slug, tests);
      journal.write({ e: "broken", slug: done.slug, tests, why: reason });
    }
    log(`${done.slug}: broke ${branch} and cannot be taken out (${stuck.files.join(", ")}): repaired on top of it`);
    spawn(mend(entry, reason, tests));
    return true;
  }

  return { joinable, landable, joinRound, landRound, suiteRound, mend };
}
