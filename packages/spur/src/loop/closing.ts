/** Bookkeeping by program: the ledger, the last stage, and where there is a chief its look back, for whatever finished meanwhile. */
import { firstLine } from "./calls.js";
import type { Chief } from "./chief.js";
import { FatalRunError } from "./errors.js";
import type { Lastly } from "./lastly.js";
import { ledger } from "./ledger.js";
import type { Run } from "./run.js";
import type { Settled } from "./types.js";

export function closing(run: Run, chief: Chief, { owed, finishItems }: Lastly) {
  const { state, settings, deps, journal, log, begin, busy, withLedger, untested, settled, sightings, proposed, regressions, inHand, wake } = run;
  const book = ledger(settings.ledger, deps.cwd);

  /** What ended and could not be written into the ledger: the next round writes it too. */
  let unwritten: Settled[] = [];

  /** `look`: the chief looks over the run first; with `last`, it reports. */
  async function closeRound(look: boolean, last: boolean): Promise<void> {
    const round = begin("close");
    const [from, upto] = [state.booked, settled.length];
    try {
      const batch = settled.slice(from, upto);
      state.booked = upto;
      const durable = look ? await chief.round([], last) : undefined;
      // An item that goes on keeps its worktree and its build; everything else goes, now that the chief has looked at it.
      for (const { slug, outcome, note, worktree } of batch) if (outcome !== "in_progress" && !inHand(slug) && !untested.has(slug)) owed.set(slug, { slug, branch: note.branch, worktree, merged: outcome === "merged" && settings.deliver === "merge" });
      const ended = [...unwritten, ...batch];
      const written = withLedger(async () => book.book({ ended, proposed: durable, today: new Date().toISOString().slice(0, 10) }));
      const [failed] = await Promise.all([written.then(() => undefined, firstLine), finishItems(`w${round}`)]);
      unwritten = failed === undefined ? [] : ended;
      if (failed !== undefined) log(`ledger: not written: ${failed}`);
      else journal.write({ e: "closed", upto, sightings, proposed, regressions });
    } catch (error) {
      state.booked = from;
      if (error instanceof FatalRunError) return;
      throw error;
    } finally {
      busy.close = false;
      wake();
    }
  }

  return { closeRound };
}
