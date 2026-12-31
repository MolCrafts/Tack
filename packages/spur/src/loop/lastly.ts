/** The last stage: what ended items left on disk goes, and at the end what the run itself used. */
import type { Ended } from "./finish.js";
import type { Run } from "./run.js";
import type { Task } from "./types.js";

export type Lastly = ReturnType<typeof lastly>;

export function lastly(run: Run) {
  const { state, settings, past, journal, deps, branch, trunk, log, phase, taken, mergeQueue, breakers, untested, held, of, demand } = run;
  const { branchPrefix, deliver } = settings;

  /** Items that ended and still have something to remove. */
  const owed = new Map<string, Ended>(past.owed.map((one) => [one.slug, one]));
  /** Cut off now, the run still knows what to remove. Its own worktrees and those of unfinished items are found again without that. */
  const keepOwed = () => journal.write({ e: "owed", items: [...owed.values()].filter((one) => !one.unfinished && taken.has(one.slug)) });
  /** The branches the run itself works on. */
  const [queue, suite, green] = ["merge-queue", "suite", "green"].map((name) => `${branchPrefix}${name}`) as [string, string, string];

  let finishing: Promise<void> = Promise.resolve();
  /** One after another: closing a wave, green suites and a full disk each ask for it. */
  const finishItems = (when: string, keep: readonly string[] = [branch, queue, suite, green]): Promise<void> => (finishing = finishing.then(() => finish(when, keep)));

  async function finish(when: string, keep: readonly string[]): Promise<void> {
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

  /** What `finishItems` removes last, once nothing works there any more. */
  function finishOwn(when: string): Promise<void> {
    if (deliver === "merge") owed.set("merge-queue", { slug: "merge-queue", branch: queue, merged: true, ephemeral: true });
    if (trunk !== undefined) owed.set("suite", { slug: "suite", branch: suite, merged: true, ephemeral: true });
    return finishItems(when, [branch, green]);
  }

  const whereOf = ({ item, retry }: Task) => ({ slug: item.slug, branch: retry?.branch ?? item.continue_branch, worktree: retry?.worktree });

  /** The run is over: its own worktrees and builds go as well, and those of unfinished items, whose branches stay. */
  async function finishRun(before: ReadonlySet<string>): Promise<void> {
    // Others may go on with what this run leaves; what only waits for its merge is a person's.
    const verified = [...mergeQueue, ...breakers.map(({ entry }) => entry)];
    for (const { task, done } of verified) demand.settle(task.item, { state: "handed_over", note: `verified and not merged; branch ${done.branch ?? "unknown"}` });
    for (const task of held()) if (!verified.some((entry) => entry.task === task)) demand.release(task.item, `not finished: ${task.retry?.why ?? "the run ended before it"}`);
    await demand.close();
    if (deps.finisher === undefined) return;
    for (const task of held()) if (!owed.has(task.item.slug)) owed.set(task.item.slug, { ...whereOf(task), unfinished: true });
    await finishOwn("run");
    const { removed, left } = await deps.finisher.sweep(before, settings.intermediates);
    if (removed.length > 0) log(`finish run: removed from the checkout ${removed.join(", ")}`);
    if (left.length > 0) log(`finish run: new in the checkout and left there: ${left.join(", ")}`);
    // Not merged, or not proven: their branches stay on purpose, and somebody should know.
    const open = [
      ...[...verified, ...untested.values()].map(({ done: { slug, branch: its, worktree } }) => ({ slug, branch: its, worktree })),
      ...held().map(whereOf),
      ...[...of("blocked"), ...of("handed_over")].map(({ slug, note, worktree }) => ({ slug, branch: note.branch, worktree })),
    ];
    const once = open.filter((one, i) => !state.unswept.some(({ slug }) => slug === one.slug) && open.findIndex(({ slug, branch: its }) => slug === one.slug && its) === i);
    state.unswept.push(...(await deps.finisher.kept(once)));
  }

  /** Stopped or crashed: unfinished items keep all they have, for whoever carries the run on. Whatever fails here must not hide why the run ended. */
  const finishInterrupted = (before: ReadonlySet<string>) => Promise.allSettled([demand.close(10_000), finishOwn("interrupted"), deps.finisher?.sweep(before, settings.intermediates)]);

  return { owed, keepOwed, finishItems, finishRun, finishInterrupted };
}
