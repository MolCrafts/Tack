/** The last stage: what ended items left on disk goes, and at the end what the run itself used. */
import type { Ended } from "./finish.js";
import type { Run } from "./run.js";

export type Lastly = ReturnType<typeof lastly>;

export function lastly(run: Run) {
  const { state, settings, past, journal, deps, branch, trunk, log, phase, taken, mergeQueue, breakers, untested, held, of, demand } = run;
  const { branchPrefix, deliver } = settings;

  /** Items that ended and still have something to remove. */
  const owed = new Map<string, Ended>(past.owed.map((one) => [one.slug, one]));
  let owedBefore = JSON.stringify(past.owed);
  /** Cut off now, the run still knows what to remove. Its own worktrees and those of unfinished items are found again without that. */
  function keepOwed(): void {
    const items = [...owed.values()].filter((one) => one.unfinished !== true && taken.has(one.slug));
    if (JSON.stringify(items) === owedBefore) return;
    owedBefore = JSON.stringify(items);
    journal.write({ e: "owed", items });
  }
  /** The branches the run itself works on. */
  const own = [`${branchPrefix}merge-queue`, `${branchPrefix}verification`, `${branchPrefix}suite`, `${branchPrefix}green`];

  async function finishItems(when: string, keep: readonly string[] = [branch, ...own]): Promise<void> {
    const working = held().map((task) => task.item.slug);
    const items = [...owed.values()].filter((one) => one.unfinished || !working.includes(one.slug));
    if (items.length === 0 || deps.finisher === undefined) return;
    phase("Finish");
    const others = working.filter((slug) => !items.some((one) => one.slug === slug));
    const { done, left } = await deps.finisher.finish({ items, others, keep, root: settings.workRoot, target: branch, evidenceRoot: settings.evidenceRoot, clusters: settings.clusters });
    // What is left is tried again with the next items, and once more at the end.
    for (const { slug } of items) if (!left.some((one) => one.slug === slug)) owed.delete(slug);
    state.unswept = left;
    keepOwed();
    log(`finish ${when}: ${items.length} items, removed ${done.join(", ") || "their work directories"}${left.length > 0 ? `; still there: ${left.map(({ slug, why }) => `${slug} (${why})`).join("; ")}` : ""}`);
  }

  /** The run is over: its own worktrees and builds go as well, and those of unfinished items, whose branches stay. */
  async function finishRun(before: ReadonlySet<string>): Promise<void> {
    // Others may go on with what this run leaves; what only waits for its merge is a person's.
    const green = [...mergeQueue, ...breakers.map(({ entry }) => entry)];
    for (const { task, done } of green) demand.settle(task.item, { state: "handed_over", note: `verified and not merged; branch ${done.branch ?? "unknown"}` });
    for (const task of held()) if (!green.some((entry) => entry.task === task)) demand.release(task.item, `not finished: ${task.retry?.why ?? "the run ended before it"}`);
    await demand.close();
    if (deps.finisher === undefined) return;
    for (const { item: one, retry } of held()) if (!owed.has(one.slug)) owed.set(one.slug, { slug: one.slug, branch: retry?.branch ?? one.continue_branch, worktree: retry?.worktree, unfinished: true });
    if (deliver === "merge") owed.set("merge-queue", { slug: "merge-queue", branch: own[0], merged: true });
    if (trunk !== undefined) owed.set("suite", { slug: "suite", branch: own[2], merged: true });
    owed.set("verification", { slug: "verification", branch: own[1], unfinished: true });
    await finishItems("run", [branch, own[3]!]);
    const { removed, left } = await deps.finisher.sweep(before, settings.intermediates);
    if (removed.length > 0) log(`finish run: removed from the checkout ${removed.join(", ")}`);
    if (left.length > 0) log(`finish run: new in the checkout and left there: ${left.join(", ")}`);
    // Not merged, or not proven: their branches stay on purpose, and somebody should know.
    const open = [
      ...[...mergeQueue, ...breakers.map(({ entry }) => entry), ...untested.values()].map(({ done }) => ({ slug: done.slug, branch: done.branch, worktree: done.worktree })),
      ...held().map(({ item: one, retry }) => ({ slug: one.slug, branch: retry?.branch ?? one.continue_branch, worktree: retry?.worktree })),
      ...[...of("blocked"), ...of("handed_over")].map(({ slug, note, worktree }) => ({ slug, branch: note.branch, worktree })),
    ];
    const once = open.filter((one, i) => !state.unswept.some(({ slug }) => slug === one.slug) && open.findIndex(({ slug, branch: its }) => slug === one.slug && its) === i);
    state.unswept = [...state.unswept, ...(await deps.finisher.kept(once))];
  }

  return { owed, keepOwed, finishItems, finishRun };
}
