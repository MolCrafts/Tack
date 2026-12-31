/**
 * Merging by program, testing afterwards: finished branches go into the target
 * branch after a quick check, the complete suites follow there, and what
 * breaks them is taken out again and goes back to its author.
 */
import { firstLine, LONGEST_PAUSE } from "./calls.js";
import { causesOf } from "./complaints.js";
import { FatalRunError } from "./errors.js";
import type { Lastly } from "./lastly.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Landings } from "./merged.js";
import { type Breaker, MERGE_TRIES, type Queued, type Run } from "./run.js";
import type { Direct, Landing, Ran, Trunk } from "./trunk.js";
import type { Culprits, Task, Work } from "./types.js";

/** Between two looks at whether git would move the target branch now. */
const LOOK = 30_000;
/** How long the last branches wait for a target branch that git does not move, before the run ends without them. */
const REFUSED_FOR = 45 * 60_000;
/** Complete suites that fail on one commit without anybody being found who broke it, before they wait for the next merge. */
const RED_TRIES = 3;
/** Items one and the same failure of the quick check may stop before its cause is an item of its own. */
const SAME_FAILURE = 3;
/** The complete suites have become slow when they take this many times what they took at first, and minutes more. */
const SLOWER = { times: 1.5, minutes: 5 };

export type Merging = ReturnType<typeof merging>;

export function merging(run: Run, { take, settle, giveBack }: Lifecycle, { land, movedOn, takenOut }: Landings, { owed, keepOwed, finishItems }: Lastly) {
  const { state, settings, past, branch, verifyFp, gates, journal, repository, office, signal, log, phase, fact, tell, begin, busy, spawn, item, writing, mergeQueue, reconciling, breakers, knownRed, untested, clashes, settled, taken, rounds, inHand, inFlight, wait, wake } = run;
  const { mergeBatch, newItems, splitAfter } = settings;

  /** The last red suites led to a test of a newer commit, not to a search. */
  let retested = false;
  /** Who broke the branch, when somebody changed it during the search: used if the same tests still fail there. */
  let found: { failing: string[]; answer: Culprits } | undefined;
  /** Where the target branch was when this part of the run began, and what others have put there since. */
  const began = state.head;
  const outside = new Set<string>();
  const tripped = new Map(Object.entries(past.tripped).map(([cause, slugs]) => [cause, new Set(slugs)]));
  let suiteMinutes = { first: past.suiteMinutes, said: 0 };

  /** Says once what others committed to the target branch themselves: nothing here has checked it. */
  async function lookOutside(own: Trunk): Promise<void> {
    if (began === undefined) return;
    const fresh = (await own.direct(began)).filter(({ commit }) => !outside.has(commit));
    if (fresh.length === 0) return;
    for (const { commit } of fresh) outside.add(commit);
    state.outside.push(...fresh);
    fact({ fact: "outside", commits: fresh });
    log(`${branch}: ${fresh.length} commits that this run did not make: ${named(fresh)}`);
  }
  const named = (commits: readonly Direct[]) => `${commits.slice(0, 5).map(({ commit, author, subject }) => `${commit.slice(0, 9)} (${author}: ${subject})`).join(", ")}${commits.length > 5 ? ` and ${commits.length - 5} more` : ""}`;

  /** Those that may go in now, repairs of the target branch first: what failed on its own newest commit waits for another. */
  const mergeable = () => mergeQueue.filter((entry) => entry.notOn === undefined || entry.notOn !== state.head).sort((a, b) => Number(knownRed.has(b.done.slug)) - Number(knownRed.has(a.done.slug)));

  async function gatherRound(own: Trunk): Promise<void> {
    const round = begin("merge");
    phase("Deliver");
    const batch = mergeable().slice(0, mergeBatch);
    for (const entry of batch) mergeQueue.splice(mergeQueue.indexOf(entry), 1);
    state.merging = batch;
    try {
      await lookOutside(own);
      // Taken out first: what goes in now is checked without them.
      while (breakers.length > 0) {
        if (!(await takeOut(own, breakers[0]!))) return void mergeQueue.unshift(...batch);
        breakers.shift();
      }
      const asVerified: Queued[] = [];
      for (const entry of batch) if (!(await movedOn(entry))) asVerified.push(entry);
      state.merging = asVerified;
      await admit(own, asVerified, round);
    } finally {
      state.merging = [];
      busy.merge = false;
      wake();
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

  /** Merge these and run the quick check once for all; when it fails, the one its errors name goes by itself, else each half. */
  async function admit(own: Trunk, batch: readonly Queued[], round: number): Promise<void> {
    if (batch.length === 0) return;
    // The other half met a target branch that git does not move.
    if (state.refusal?.due === false) return void mergeQueue.unshift(...batch);
    const { merged, inside, refused } = await own.gather(batch.map(({ done }) => done.branch!));
    const byBranch = (name: string) => batch.find(({ done }) => done.branch === name)!;
    for (const name of inside) await arrived(own, byBranch(name), round);
    for (const one of refused) count(one.standing);
    const going = merged.map(({ branch: name, commit, joined }) => ({ entry: byBranch(name), commit, joined }));
    if (going.length > 0) await enter(own, going, round);
    // Only now: before the others are in, whoever settles the conflict merges a target branch that does not have it yet.
    for (const one of refused) spawn(reconcile(byBranch(one.branch), one.files.length > 0 ? `git merge conflicts in ${one.files.join(", ")}.` : `git merge failed: ${one.output}.`));
  }

  /** What was merged on trial, checked together and moved into the target branch. */
  async function enter(own: Trunk, going: readonly { entry: Queued; commit: string; joined?: string[] }[], round: number): Promise<void> {
    for (const { entry, joined } of going) if (joined !== undefined) log(`${entry.done.slug}: both sides only added to ${joined.join(", ")}: both kept`);
    // What was joined by program has been read by nobody.
    const ran: Ran = going.every(({ entry, joined }) => entry.unchecked && joined === undefined) ? { ok: true, output: "" } : await own.check();
    signal.throwIfAborted();
    if (ran.ok) {
      if (landing(own, await own.land())) {
        state.head = await own.head();
        for (const { entry, commit } of going) {
          const one = { ...entry, done: { ...entry.done, merge: commit } };
          untested.set(one.done.slug, one);
          land(one, round);
        }
      } else {
        state.head = await own.head();
        mergeQueue.unshift(...going.map(({ entry }) => entry));
      }
    } else if (going.length === 1) {
      const [{ entry }] = going as [(typeof going)[number]];
      countCauses(entry.done.slug, ran);
      spawn(reconcile(entry, `merged into ${branch} at ${state.head?.slice(0, 9)}, the project's quick check fails: ${ran.output}`, true));
    } else {
      // One of them fails, whatever an agent said about it before.
      const each = going.map(({ entry }) => ({ ...entry, unchecked: false }));
      const together = `merge round ${round}: the quick check fails for ${each.map(({ done }) => done.slug).join(", ")} together`;
      const spoken = await own.suspect(ran.output, going.map(({ commit }) => commit));
      const suspect = each[going.findIndex(({ commit }) => commit === spoken)];
      if (suspect !== undefined) {
        log(`${together}: its errors name what only ${suspect.done.slug} has: that one by itself, after the others`);
        await admit(own, each.filter((one) => one !== suspect), round);
        return admit(own, [suspect], round);
      }
      log(`${together}: each half by itself`);
      const half = Math.ceil(each.length / 2);
      await admit(own, each.slice(0, half), round);
      await admit(own, each.slice(half), round);
    }
  }

  /** The target branch had this branch before it was merged now: git knows by which merge, and whether that was undone. */
  async function arrived(own: Trunk, entry: Queued, round: number): Promise<void> {
    const { task, work, done } = entry;
    const merge = await own.mergeOf(done.branch!);
    const undone = merge && (await own.undone(merge));
    if (undone) return giveBack(task, work, takenOut("it was taken out of the target branch, and nothing was changed since", undone), false, true);
    // Its author, or who repaired it, committed nothing after the merge that is known to be wrong.
    const known = merge === undefined || settled.some((one) => one.slug === done.slug && one.outcome === "merged" && one.note.merge === merge);
    if (known && (task.retry?.reverted || entry.mends)) return giveBack(task, work, "its merge broke the target branch, and nothing was changed since", false, true);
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
    if (files.length === 0) return;
    journal.write({ e: "clash", files: [...files] });
    for (const file of files) {
      clashes[file] = (clashes[file] ?? 0) + 1;
      const slug = `split-${file.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
      if (!newItems || clashes[file] < splitAfter || taken.has(slug) || gates.claimOf([file]).length === 0) continue;
      log(`${file} was in conflict ${clashes[file]} times: it is split`);
      take({ item: { slug, kind: "refactor", title: `Split ${file} by what each part does`, rationale: `branches conflicted in it ${clashes[file]} times`, files: file, backends: ["cpu"], acceptance: `${file} is several files, one per capability or responsibility, so that new work adds a file instead of editing this one; names, interfaces, results and speed unchanged; code is moved, not rewritten` }, round: rounds.census, touches: [], rewrites: [] }, true);
    }
  }

  /** One failure that stops one item after another has one cause: over the limit, repairing that on the target branch becomes the next item. */
  function countCauses(slug: string, ran: Ran): void {
    const over = causesOf(ran);
    if (over.length === 0) return;
    journal.write({ e: "tripped", slug, over });
    for (const cause of over) tripped.set(cause, (tripped.get(cause) ?? new Set()).add(slug));
    // One output names one cause in several lines: one item for all of them.
    const common = over.filter((cause) => tripped.get(cause)!.size >= SAME_FAILURE);
    const id = common[0]?.toLowerCase().replace(/[^a-z]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    if (!newItems || !id || common.some((cause) => causesTaken.has(cause)) || taken.has(`cause-${id}`)) return;
    for (const cause of common) causesTaken.add(cause);
    const met = [...tripped.get(common[0]!)!];
    log(`the same failure of the quick check stopped ${met.join(", ")}: its cause is repaired once: ${firstLine(common[0]!)}`);
    take({ item: { slug: `cause-${id}`, kind: "refactor", title: "Repair once what stops one branch after another at its merge", rationale: `the quick check failed in the same way when ${met.join(", ")} were merged: ${common.slice(0, 5).join("; ")}`, backends: ["cpu"], acceptance: `find why ${branch} is so close to this failure that work which is right by itself meets it, and repair that there, so that further items of this kind pass; no limit, check or test is loosened; names, interfaces, results and speed unchanged. If the cause is no longer in ${branch}, say so and change nothing` }, round: rounds.census, touches: [], rewrites: [] }, true);
  }
  const causesTaken = new Set<string>();

  /** One agent settles a merge in the item's own worktree, beside everything else, and says what has to be checked again. */
  async function reconcile(entry: Queued, found: string, checkFailed = false): Promise<void> {
    const { task, work, done } = entry;
    const { slug } = done;
    const times = (entry.settledTimes ?? 0) + 1;
    reconciling.set(slug, entry);
    tell(slug, { state: "green", note: `merge to settle: ${firstLine(found)}` });
    log(`${slug}: ${firstLine(found)}`);
    const at = state.head ?? "";
    let answer;
    try {
      answer = times > MERGE_TRIES ? null : await item.reconcile(work, found, times, at);
    } catch (error) {
      if (error instanceof FatalRunError) {
        mergeQueue.push(entry);
        return;
      }
      throw error;
    } finally {
      reconciling.delete(slug);
      wake();
    }
    if (answer === null) return giveBack(task, work, `merge failed ${times > MERGE_TRIES ? `${MERGE_TRIES} times` : "and nobody settled it"}: ${found}`);
    // Only a check can fail without this branch as well: another fault of the target branch holds up no merge that was settled.
    if (answer.elsewhere && checkFailed) {
      log(`${slug}: ${branch} fails without it as well: it waits for the next commit there`);
      return void mergeQueue.push({ ...entry, notOn: at });
    }
    if (answer.status !== "green") return giveBack(task, work, `merge failed: ${answer.summary}`);
    log(`${slug}: merge settled, to check again: ${answer.rerun} (${answer.why})`);
    if (answer.rerun !== "all" || entry.mends) {
      const unchecked = answer.rerun === "nothing";
      const freshSha =
        answer.head_sha && /^[0-9a-f]{7,40}$/i.test(answer.head_sha)
          ? answer.head_sha
          : done.branch
            ? await repository.head(done.branch)
            : undefined;
      const nextDone = { ...done, verified_commit: freshSha };
      journal.write({ e: "verified", slug, fp: verifyFp, done: nextDone, settledTimes: times, unchecked });
      return void mergeQueue.push({ ...entry, done: nextDone, settledTimes: times, unchecked, notOn: undefined });
    }
    const again: Task = { ...task, merges: times };
    writing.set(slug, again);
    tell(slug, { state: "writing", note: `verified again after a merge: ${answer.why}` });
    let checked: Work;
    try {
      checked = await item.checkAgain({ ...work, pass: undefined, fault: undefined, unresolved: undefined }, times);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof FatalRunError) {
        mergeQueue.push(entry);
        return;
      }
      checked = { ...work, crashed: firstLine(error) };
    } finally {
      writing.delete(slug);
      wake();
    }
    settle(again, checked);
  }

  /** Its merge broke the target branch and stays in: an agent repairs that at once, beside everything else, and the rest of the item waits. */
  async function mend(entry: Queued, reason: string, tests: readonly string[]): Promise<void> {
    const { task, work, done } = entry;
    writing.set(done.slug, task);
    tell(done.slug, { state: "writing", note: `repairs ${branch}: ${reason}` });
    let answer;
    try {
      answer = await item.mend(work, reason, tests, done.merge!);
    } catch (error) {
      if (error instanceof FatalRunError) return;
      throw error;
    } finally {
      writing.delete(done.slug);
      wake();
    }
    if (answer?.status !== "green") return giveBack(task, work, `it was merged and the complete suites failed on ${branch}: ${reason}. It is still in ${branch}: merge ${branch} into the branch and repair the fault there.${answer ? ` An agent tried: ${answer.summary}` : ""}`, false, true);
    const freshSha =
      answer.head_sha && /^[0-9a-f]{7,40}$/i.test(answer.head_sha)
        ? answer.head_sha
        : done.branch
          ? await repository.head(done.branch)
          : undefined;
    const nextDone = { ...done, verified_commit: freshSha };
    log(`${done.slug}: ${branch} is repaired, to be merged first: ${answer.why}`);
    tell(done.slug, { state: "green", note: `repairs ${branch}` });
    mergeQueue.push({ task, work, done: nextDone, mends: answer.rerun === "all" ? { again: `${answer.summary} (${answer.why})` } : {} });
  }

  /** The complete suites on the target branch's newest commit; merges go on meanwhile. */
  async function suiteRound(own: Trunk): Promise<void> {
    state.testing = true;
    const among = [...untested];
    const amongMap = new Map(among);
    const commit = await own.head();
    const before = Object.fromEntries(knownRed);
    const from = Date.now();
    try {
      await lookOutside(own);
      const ran = await own.test(commit);
      signal.throwIfAborted();
      const minutes = Math.round((Date.now() - from) / 60_000);
      state.tested = commit;
      state.passed = ran.ok;
      fact({ fact: "suite", commit, ok: ran.ok, minutes });
      log(`complete suites ${ran.ok ? "passed" : "FAILED"} at ${branch} ${commit.slice(0, 9)} after ${minutes} min${ran.ok ? `: ${among.length} more merges are proven` : `: ${firstLine(ran.output)}`}`);
      if (ran.ok) {
        state.greenAt = commit;
        state.reds = 0;
        found = undefined;
        journal.write({ e: "suite", commit, ok: true, reds: 0, minutes });
        const { first = minutes, said } = suiteMinutes;
        const slow = minutes >= first + SLOWER.minutes && minutes >= Math.max(first, said) * SLOWER.times;
        suiteMinutes = { first, said: slow ? minutes : said };
        if (slow) log(`the complete suites take ${minutes} min, ${first} at first: every merge waits that much longer for its proof; look at which tests grew and whether they run in parallel`);
        if (knownRed.size > 0) journal.write({ e: "mended" });
        knownRed.clear();
        for (const [slug, { done, task, work }] of among) {
          untested.delete(slug);
          // Now nobody needs its branch or its build any more.
          if (!inHand(slug)) owed.set(slug, { slug, branch: done.branch, worktree: work.impl?.worktree_path ?? task.retry?.worktree, merged: true });
        }
        keepOwed();
        if (owed.size > 0) spawn(finishItems("suite-green"));
        return;
      }
      // When the branch moved during the test, what was repaired since is in no commit but the newer one.
      const known = (await own.head()) === commit ? Object.fromEntries(knownRed) : before;
      const fresh = ran.failing?.filter((name) => !Object.values(known).flat().includes(name));
      if (fresh?.length === 0) {
        log(`${branch} fails only what is known, broken by ${Object.keys(known).join(", ")}: nobody looks for it again`);
        journal.write({ e: "suite", commit, ok: false, reds: state.reds, onlyKnown: true });
        return;
      }
      // Attribute failures ONLY among merges actually contained in `commit`:
      // merges known before `test(commit)` started, or pre-existing merges recovered via `arrived()` whose merge commit is an ancestor of `commit`
      // — never newer merges that landed after `commit`.
      const testedMerges: Queued[] = [];
      for (const entry of untested.values()) {
        const merge = entry.done.merge;
        if (merge === undefined) continue;
        if (amongMap.has(entry.done.slug) || (await repository.contains(commit, merge)) === true) testedMerges.push(entry);
      }
      const testedSlugs = new Set(testedMerges.map(({ done }) => done.slug));
      // Somebody may have repaired it there meanwhile: the newer commit is tested before anybody looks for who broke this one.
      // Once: who commits there all the time must not keep the search from starting.
      const once = !retested && testedMerges.length > 0;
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
      let answer: Culprits | null;
      try {
        // None is in there: no agent can find who broke it, and looking would hold up the next test.
        if (testedMerges.length === 0) answer = null;
        else if (kept !== undefined) answer = kept.answer;
        else answer = await office.culprits({ commit, green: state.greenAt, output: ran.output, failing: ran.failing ?? [], known, tree: await own.suiteTree(), merged: testedMerges.map(({ done }) => ({ slug: done.slug, merge: done.merge!, branch: done.branch! })) });
      } catch (error) {
        if (error instanceof FatalRunError) return;
        throw error;
      }
      // The search takes a while: a merge is not taken out for what somebody has repaired since.
      if (await repaired()) {
        if (answer !== null && fresh !== undefined) found = { failing: fresh, answer };
        return;
      }
      const broken = kept?.failing ?? fresh;
      const others = testedMerges.length > 0 ? [] : state.outside;
      log(`${branch} is red: ${testedMerges.length === 0 ? `nothing that this run merged is in it${others.length > 0 ? `; others committed there: ${named(others)}` : ""}` : (answer?.summary ?? "nobody could say why")}`);
      const guilty = (answer?.culprits ?? []).filter(({ slug }) => testedSlugs.has(slug) && untested.has(slug));
      for (const { slug, why: reason, tests } of guilty) breakers.push({ entry: untested.get(slug)!, why: reason, tests: (guilty.length === 1 ? broken : broken?.filter((name) => tests?.includes(name))) ?? [] });
      state.reds = guilty.length > 0 ? 0 : state.reds + 1;
      journal.write({ e: "suite", commit, ok: false, reds: state.reds, onlyKnown: false });
      // Nobody broke it: the same commit once more, before it waits for the next merge.
      if (guilty.length === 0 && state.reds < RED_TRIES) state.tested = undefined;
      // What fails besides the answer that was kept is looked into next.
      if (kept !== undefined && fresh?.some((name) => !kept.failing.includes(name))) state.tested = undefined;
    } finally {
      state.testing = false;
      wake();
    }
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
      giveBack(task, work, takenOut(`it was merged and the complete suites failed on ${branch}: ${reason}`, (await own.undone(done.merge!)) ?? state.head), false, true);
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

  return { mergeable, gatherRound, suiteRound, mend };
}
