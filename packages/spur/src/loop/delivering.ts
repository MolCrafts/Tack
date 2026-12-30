/** Merging by an agent: one round at a time takes all branches that are green by then, or opens their pull requests. */
import { PATIENCE } from "./calls.js";
import { FatalRunError } from "./errors.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Landings } from "./merged.js";
import { MERGE_TRIES, type Queued, type Run } from "./run.js";
import type { Deliver } from "./types.js";

export function delivering(run: Run, { finish, giveBack }: Lifecycle, { holds, land, movedOn }: Landings) {
  const { state, settings, branch, calls, office, log, phase, begin, busy, mergeQueue, wake } = run;
  const { mergeBatch, deliver } = settings;

  async function mergeRound(): Promise<void> {
    const round = begin("merge");
    phase("Deliver");
    const batch: Queued[] = [];
    state.merging = mergeQueue.splice(0, state.mergesLost >= MERGE_TRIES ? 1 : mergeBatch);
    try {
      for (const entry of state.merging) {
        // Cut off between the merge and its record: there is nothing left to do for this one.
        if (entry.task.begun && entry.done.why === undefined && (await holds(entry.done))) land(entry, round);
        else if (!(await movedOn(entry))) batch.push(entry);
      }
      state.merging = batch;
      if (batch.length === 0) return;
      if (state.draining || state.halt === "fatal_env") {
        mergeQueue.unshift(...batch);
        return;
      }
      const greens = batch.filter((entry) => entry.done.why === undefined);
      let answer: Deliver | null;
      try {
        answer = await office.deliver({ round, greens: greens.map((entry) => entry.done), held: batch.filter((entry) => entry.done.why !== undefined).map((entry) => entry.done) });
      } catch (error) {
        if (error instanceof FatalRunError) {
          mergeQueue.unshift(...batch);
          return;
        }
        throw error;
      }
      if (answer?.prs?.length) log(`PRs: ${answer.prs.join(" ")}`);
      state.merging = [];
      state.mergesLost = answer === null ? state.mergesLost + 1 : 0;
      // No answer says nothing about the branches: they are still verified, so only the merge is tried again. Only one that
      // breaks its merge alone, again and again, while other agents answer, goes back to its author.
      const breaks = answer === null && batch.length === 1 && state.mergesLost >= 2 * MERGE_TRIES && calls.silent < state.mergesLost;
      const lost = answer === null && !breaks;
      // The target branch says what landed, also when the step died after the merge; the step's word counts where git cannot tell.
      const inTarget = new Map(await Promise.all(greens.map(async ({ done }) => [done.slug, await holds(done)] as const)));
      for (const entry of batch) {
        const { task, work, done } = entry;
        const { slug } = done;
        const reported = answer?.merged.includes(slug) ?? false;
        const inside = inTarget.get(slug);
        if (done.why === undefined && (inside ?? reported)) land(entry, round);
        else if (lost) mergeQueue.push(entry);
        else if (done.why !== undefined) finish(task, work, "handed_over", done);
        else if (reported && done.why === undefined && (entry.doubted ?? 0) + 1 < MERGE_TRIES) {
          log(`deliver-w${round} calls ${slug} merged, but ${branch} does not hold ${done.branch}: it is merged again`);
          mergeQueue.push({ ...entry, doubted: (entry.doubted ?? 0) + 1 });
        } else giveBack(task, work, `${deliver === "merge" ? "merge" : "PR"} failed: ${why(answer, slug)}`);
      }
      if (lost && state.mergesLost >= PATIENCE) state.halt ??= "no_answers";
      else if (lost && mergeQueue.length > 0) {
        log(`deliver-w${round} gave no answer: what it left out goes back to the merge queue`);
        await calls.rest(state.mergesLost);
      }
      if (breaks) state.mergesLost = 0;
    } finally {
      state.merging = [];
      busy.merge = false;
      wake();
    }
  }
  const why = (answer: Deliver | null, slug: string) => (answer === null ? "the merge step died" : (answer.reasons?.find((reason) => reason.slug === slug)?.why ?? answer.summary));

  return { mergeRound };
}
