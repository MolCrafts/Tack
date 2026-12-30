/** Puts everything where an earlier part of this run was cut off. */
import type { Lifecycle } from "./lifecycle.js";
import type { Landings } from "./merged.js";
import type { Merging } from "./merging.js";
import { type Queued, type Run, stateOf } from "./run.js";
import { type Done, type Item, OWNER, type Task } from "./types.js";

export async function carryOn(run: Run, { giveBack, unpark }: Lifecycle, { takenOut }: Landings, { mend }: Merging): Promise<void> {
  const { state, settings, past, journal, repository, branch, trunk, usableNames, verifyFp, log, fact, tell, told, spawn, pool, mergeQueue, parked, depsGraph, untested, settled, areaOf, taken, rounds, of, landed, inHand, demand } = run;
  const { verified, branchPrefix, newItems, tooling } = settings;
  settled.push(...past.settled);
  state.booked = past.closed;
  if (rounds.census > 0) fact({ fact: "census", round: rounds.census });
  for (const [slug, { item: one, round }] of Object.entries(past.taken)) {
    if (one.area) areaOf.set(slug, one.area);
    tell(slug, { ...told(one, round), state: "queued" });
  }
  for (const entry of settled) tell(entry.slug, { state: stateOf(entry), note: entry.note.why ?? entry.note.speed, earlier: true });
  // Verified by an earlier run and not merged: straight to the merge queue, unless this run has worked on it again since.
  const over = new Set(settled.filter((entry) => entry.outcome !== "in_progress").map((entry) => entry.slug));
  const reopened = new Set(past.open.filter((one) => one.retry !== undefined || one.item.continue_why !== undefined || one.steps > 0).map((one) => one.item.slug));
  const early = verified.filter(({ slug }) => !over.has(slug) && !reopened.has(slug));
  for (const one of early) {
    const kept = one.branch ?? `${branchPrefix}${one.slug}`;
    const its: Item = {
      slug: one.slug,
      title: one.title ?? one.slug,
      kind: one.kind ?? "capability",
      acceptance: "as its ledger entry says",
      closes: one.closes ?? [],
      ...(one.area && { area: String(one.area) }),
      ...(one.backends && { backends: one.backends }),
      continue_branch: kept,
    };
    const required = its.backends ?? usableNames;
    taken.add(its.slug);
    if (its.area) areaOf.set(its.slug, its.area);
    if (!past.open.some((other) => other.item.slug === its.slug)) journal.write({ e: "queued", item: its, round: 0 });
    tell(its.slug, { ...told(its, 0), state: "green", note: one.note ?? "verified in an earlier run" });
    mergeQueue.push({
      task: { item: its, round: 0, touches: [], rewrites: [], begun: true },
      work: { item: its, required, research: null, impl: { status: "green", summary: "verified in an earlier run", branch: kept, worktree_path: one.worktree }, earlier: true },
      done: {
        slug: its.slug,
        kind: its.kind,
        branch: kept,
        worktree: one.worktree,
        verified_commit: one.commit,
        backends: required,
        closes: its.closes ?? [],
        repairs: 0,
        evidence: [],
        speed: one.note ?? "timed in an earlier run",
        accuracy: "verified in an earlier run",
        optimize: [],
      },
    });
  }
  if (early.length > 0) log(`verified in an earlier run, to be merged first: ${early.map((one) => one.slug).join(", ")}`);
  for (const { item: one, round, retry, on = [], why, steps: done, written } of past.open.filter((open) => !early.some(({ slug }) => slug === open.item.slug))) {
    if (one.kind === "tooling" && !tooling) {
      log(`${one.slug}: left out: this run takes no tooling`);
      continue;
    }
    // Research alone is no beginning: many items are read ahead of those that are written.
    const code = retry !== undefined || one.continue_branch !== undefined || written === true || (done > 0 && ((await repository.changed(branch, `${branchPrefix}${one.slug}`)) ?? []).length > 0);
    if (!newItems && !code) {
      log(`${one.slug}: left for later: nobody has begun it`);
      tell(one.slug, { ...told(one, round), state: "later", note: "nobody has begun it, and new_items is off" });
      continue;
    }
    const task: Task = { item: one, round, touches: [], rewrites: [], carried: true, ...(retry !== undefined && { retry }), ...(code && { begun: true }) };
    const graphDeps = [...new Set([...(one.after ?? []), ...on.filter((dep) => dep !== OWNER)])];
    if (graphDeps.length > 0) depsGraph.add(one.slug, graphDeps);
    const waitsOn = [...new Set([...on, ...depsGraph.prereqs(one.slug)])];
    const cached = waitsOn.length === 0 ? past.verified[one.slug] : undefined;
    // In non-trunk (agent-merge) mode, if target branch moved since verification, fall back to replay/re-verify instead of blind merge.
    const targetAligned = trunk !== undefined || cached?.targetHead === undefined || state.head === undefined || state.head === cached.targetHead;
    const stillAtHead = targetAligned && cached !== undefined && cached.fp === verifyFp && (cached.done.verified_commit === undefined || !cached.done.branch || ((await repository.head(cached.done.branch)) ?? cached.done.verified_commit).startsWith(cached.done.verified_commit));
    if (stillAtHead && cached !== undefined) {
      const required = cached.done.backends ?? one.backends ?? usableNames;
      mergeQueue.push({
        task: { ...task, begun: true },
        work: {
          item: one,
          required,
          research: null,
          impl: { status: "green", summary: "verified before restart", branch: cached.done.branch, worktree_path: cached.done.worktree },
          earlier: true,
        },
        done: cached.done,
        ...(cached.settledTimes !== undefined && { settledTimes: cached.settledTimes }),
        ...(cached.unchecked !== undefined && { unchecked: cached.unchecked }),
      });
      tell(one.slug, { state: "green", attempt: (retry?.attempt ?? 0) + 1, note: cached.done.speed });
      taken.add(one.slug);
      continue;
    }
    if (waitsOn.length > 0) parked.set(one.slug, { task, on: waitsOn, ...(why !== undefined && { why }) });
    else pool.push(task);
    const allDeps = depsGraph.prereqs(one.slug);
    tell(one.slug, { state: waitsOn.length > 0 ? "parked" : "queued", attempt: (retry?.attempt ?? 0) + 1, note: why ?? retry?.why ?? (waitsOn.length > 0 ? `after ${waitsOn.join(", ")}` : undefined), asks: waitsOn.includes(OWNER), ...(allDeps.length > 0 && { after: allDeps }), ...(retry !== undefined && { redo: retry.tune === undefined ? "failed" : "slow" }) });
    taken.add(one.slug);
  }
  for (const { slug } of settled) taken.add(slug);
  // Merged by an earlier part of the run and not proven yet: it may still have to be taken out again.
  if (trunk !== undefined)
    for (const { slug, note, wave, worktree } of of("merged")) {
      // Merged just before a cut, it was recorded without its merge commit.
      const merge = note.merge ?? (note.branch ? await trunk.mergeOf(note.branch) : undefined);
      if (merge === undefined || (state.greenAt !== undefined && (await repository.contains(state.greenAt, merge)))) continue;
      const its = past.taken[slug]?.item ?? { slug, title: slug, kind: "capability" as const, acceptance: "as its ledger entry says" };
      const kept = { ...its, continue_branch: note.branch ?? `${branchPrefix}${slug}` };
      const entry: Queued = { task: { item: kept, round: wave, touches: [], rewrites: [] }, work: { item: kept, required: its.backends ?? usableNames, research: null, impl: { status: "green", summary: "merged before", branch: kept.continue_branch, worktree_path: worktree }, earlier: true }, done: { ...(note as Done), slug, merge } };
      const undone = await trunk.undone(merge);
      // Cut off between the revert and its record.
      if (undone !== undefined) giveBack(entry.task, entry.work, takenOut("it was merged and taken out again", undone), false, true);
      else untested.set(slug, entry);
    }
  // Its repair was cut off, or had not begun.
  for (const [slug, { tests, why: reason }] of Object.entries(past.broken)) {
    const entry = untested.get(slug);
    if (entry !== undefined && !inHand(slug)) spawn(mend(entry, reason, tests));
  }
  // What an earlier part of the run reached and could not write to the backlog any more.
  const ended = settled.filter((entry, i) => entry.outcome !== "in_progress" && settled.findLastIndex(({ slug }) => slug === entry.slug) === i);
  const catchUp = async () => {
    const there = new Map((await demand.list()).map((entry) => [entry.item.slug, entry.state]));
    for (const { slug, outcome, note } of ended) {
      const its = past.taken[slug]?.item;
      if (its !== undefined && outcome !== "in_progress" && ["open", "claimed"].includes(there.get(slug) ?? "")) demand.settle(its, { state: outcome, note: note.why ?? note.speed, ...(note.merge && { commit: note.merge }) });
    }
  };
  if (demand.shared && ended.length > 0) spawn(catchUp());
  unpark();
  if (past.calls > 0) log(`carrying on: ${landed().length} merged before, ${past.open.length} items go on where they were${past.open.length ? `: ${past.open.map((one) => one.item.slug).join(", ")}` : ""}`);
}
