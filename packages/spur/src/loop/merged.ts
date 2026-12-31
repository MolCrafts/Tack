/** What both ways to merge share: the round, a branch that arrived in the target branch, one that moved since it was verified, and one that was taken out again. */
import { FatalRunError } from "./errors.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Queued, Run } from "./run.js";
import type { Done } from "./types.js";

export type Landings = ReturnType<typeof landings>;

/** The answer of an agent; undefined when the environment broke, which has ended the run: what it was asked about stays as it is. */
export const unlessFatal = <T>(asked: Promise<T>): Promise<T | undefined> =>
  asked.catch((error: unknown) => {
    if (error instanceof FatalRunError) return undefined;
    throw error;
  });

export function landings(run: Run, { finish, giveBack }: Lifecycle) {
  const { state, settings, branch, repository, log, phase, begin, busy, mergeQueue, knownRed, wake } = run;
  const { deliver } = settings;

  /** One round: it takes these out of the queue, and `merge` puts back what is to be tried again. */
  async function round(batch: readonly Queued[], merge: (round: number) => Promise<void>): Promise<void> {
    const number = begin("merge");
    phase("Deliver");
    for (const entry of batch) mergeQueue.splice(mergeQueue.indexOf(entry), 1);
    state.merging = batch;
    try {
      await merge(number);
    } finally {
      state.merging = [];
      busy.merge = false;
      wake();
    }
  }

  /** Whether the target branch has this branch; undefined where git cannot say, and for PRs, which merge later. */
  const holds = async ({ branch: own }: Done) => (deliver === "merge" && own ? repository.contains(branch, own) : undefined);

  function land({ task, work, done, mends }: Queued, round: number): void {
    log(`merged ${done.slug} (round ${round})`);
    finish(task, work, "merged", done);
    for (const one of [done.slug, ...(done.closes ?? [])]) knownRed.delete(one);
    state.landedSinceCensus = true;
    state.emptyCensus = 0;
    if (mends?.again !== undefined) giveBack(task, work, `its repair of ${branch} is merged and has not been reviewed: ${mends.again} Merge ${branch} into the branch, look at the repair as part of the item, and change only what is wrong.`, true);
  }

  /** What an earlier run verified is that commit and no other: a branch that moved since is worked on again. */
  async function movedOn({ task, work, done }: Queued): Promise<boolean> {
    if (done.verified_commit === undefined || !done.branch) return false;
    const at = await repository.head(done.branch);
    if (at === undefined || at.startsWith(done.verified_commit) || (await repository.contains(branch, done.branch))) return false;
    giveBack(task, work, `its branch ${done.branch} is at ${at.slice(0, 12)}, not at the verified commit ${done.verified_commit.slice(0, 12)}: nobody has verified what changed since.`);
    return true;
  }

  /** To the author of a branch whose merge was reverted. */
  const takenOut = (what: string, by: string) => `${what}. Its merge was reverted by ${by.slice(0, 12)}. Merge ${branch} into the branch, then git revert ${by.slice(0, 12)} there to have its changes back (a later merge would leave them out), and repair the fault.`;

  return { round, holds, land, movedOn, takenOut };
}
