/** Bookkeeping by program: the ledger, the last stage, and where there is a chief its look back, for whatever finished meanwhile. */
import type { Chief } from "./chief.js";
import type { Lastly } from "./lastly.js";
import { ledger } from "./ledger.js";
import type { Run } from "./run.js";

export function closing(run: Run, chief: Chief, { owed, finishItems }: Lastly) {
  const { state, settings, deps, journal, begin, busy, withLedger, untested, settled, sightings, proposed, regressions, inHand, wake } = run;
  const book = ledger(settings.ledger, deps.cwd);

  /** `look`: the chief looks over the run first; with `last`, it reports. */
  async function closeRound(look: boolean, last: boolean): Promise<void> {
    const round = begin("close");
    const upto = settled.length;
    try {
      const ended = settled.slice(state.booked, upto);
      const durable = look ? await chief.round([], last) : undefined;
      // An item that goes on keeps its worktree and its build, one that failed its worktree; everything else goes, now that the chief has looked at it.
      for (const { slug, outcome, note, worktree } of ended) {
        if (outcome === "in_progress" || inHand(slug)) continue;
        owed.set(slug, untested.has(slug) ? { slug, worktree, proving: true } : { slug, branch: note.branch, worktree, merged: outcome === "merged" && settings.deliver === "merge", stays: outcome !== "merged" });
      }
      await Promise.all([withLedger(async () => book(ended, durable)), finishItems(`w${round}`)]);
      state.booked = upto;
      journal.write({ e: "closed", upto, sightings, proposed, regressions });
    } finally {
      busy.close = false;
      wake();
    }
  }

  return { closeRound };
}
