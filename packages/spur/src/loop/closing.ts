/** Bookkeeping: the retrospective, the last stage and the ledger, for whatever finished meanwhile. */
import type { Worker } from "../core/engine.js";
import { diagnoseCiChecks, shouldProposePreCommitRule } from "./ci.js";
import { FatalRunError } from "./errors.js";
import type { Lastly } from "./lastly.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";

export function closing(run: Run, { take }: Lifecycle, { owed, finishItems }: Lastly) {
  const { state, settings, gates, calls, journal, office, briefs, leads, pareto, log, phase, begin, busy, withLedger, pool, ready, researching, writing, untested, settled, areaOf, sightings, proposed, regressions, rounds, of, landed, isTooling, inHand, wake } = run;
  const { tooling, maxWaves, deliver } = settings;

  async function closeRound(): Promise<void> {
    const round = begin("close");
    const [from, upto] = [state.booked, settled.length];
    try {
      const batch = settled.slice(from, upto);
      state.booked = upto;
      const merged = of("merged", batch);
      const mergedSlugs = merged.map((entry) => entry.slug);
      const handed = of("handed_over", batch).map((entry) => entry.note);
      const followUps = [...merged, ...of("handed_over", batch)].flatMap((entry) => (entry.follow_ups ?? []).map((one) => ({ from: entry.slug, ...one })));

      // Classify deterministic static/CI failures in this batch into stable sighting keys (Rule of Two).
      const ciChecks = batch
        .filter((entry) => entry.outcome === "blocked" || entry.fault !== undefined)
        .map((entry) => ({ name: entry.slug, conclusion: "failure", log: [entry.fault, entry.note.why].filter(Boolean).join("\n") }));
      for (const diag of diagnoseCiChecks(ciChecks)) {
        if (diag.kind === "static") {
          const count = (sightings[diag.findingKey] ?? 0) + 1;
          sightings[diag.findingKey] = count;
          if (shouldProposePreCommitRule(diag, count)) log(`retro w${round}: recurring static failure ${diag.findingKey} (${count}x) qualifies for a fast pre-commit rule`);
        }
      }

      const resourceSummary = pareto.summary();
      const retro = await withLedger(() => {
        phase("Retro");
        return office.retro({ round, batch, merged: mergedSlugs, held: handed, proposed, ...(resourceSummary !== "" && { resourceSummary }) });
      });
      for (const finding of retro?.findings ?? []) sightings[finding.key] = Math.max((sightings[finding.key] ?? 0) + 1, finding.count ?? 1);
      const next = gates.durableItem(retro, sightings, [...proposed, ...landed()]);
      // One tooling item at a time, beside the work the goal asks for.
      const durable = next !== undefined && tooling && ![...pool, ...ready, ...researching.values(), ...writing.values()].some(isTooling) ? next : undefined;
      if (durable !== undefined) {
        proposed.push(durable.slug);
        // Winding down, it only goes to the ledger, for the next run.
        if (state.dry === undefined && rounds.census < maxWaves) take({ item: durable, round: rounds.census, touches: [], rewrites: [] }, true);
        log(`retro w${round}: ${durable.shared_cause} recurs, ${durable.slug} queued`);
      }
      regressions.push(...(retro?.regressions ?? []));

      // An item that goes on keeps its worktree and its build; everything else goes, now that Retro has looked at it.
      for (const { slug, outcome, note, worktree } of batch) if (outcome !== "in_progress" && !inHand(slug) && !untested.has(slug)) owed.set(slug, { slug, branch: note.branch, worktree, merged: outcome === "merged" && deliver === "merge" });
      const learnt = [...new Set(batch.map(({ slug }) => slug))].map((slug) => ({ slug, area: areaOf.get(slug), handed: journal.handovers(slug) })).filter(({ handed }) => handed.length > 0);
      const book = (lead: Worker | undefined) =>
        withLedger(() => {
          phase("Ledger");
          return office.ledger({ round, merged, blocked: of("blocked", batch), again: of("in_progress", batch), held: handed, followUps, durable, learnt, lead });
        });
      const its = new Set(batch.map(({ slug }) => areaOf.get(slug)));
      let tried = 0;
      // What is all of one area, its lead books; asked again after a failure, a new agent does.
      const record = () => (its.size === 1 && tried++ === 0 ? leads.within([...its][0], book) : book(undefined));
      const [written] = await Promise.all([calls.insist(record), finishItems(`w${round}`)]);
      if (written !== null) {
        for (const line of briefs.put(written.briefs)) log(line);
        journal.write({ e: "closed", upto, sightings, proposed, regressions });
      } else {
        // The next run reads the ledger: what is not in it is written when this one is carried on.
        log(`ledger w${round}: not written, ${upto - from} results wait`);
        state.booked = from;
        state.halt ??= "no_answers";
      }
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
