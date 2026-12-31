/**
 * The spur loop: which item gets the next free place, and what becomes of
 * it when its steps are done. It runs in this process and asks one agent at a
 * time through `call`; every judgement (what the gap is, what the oracle does,
 * whether a number is within tolerance) is an agent's, returned through a
 * schema and then gated here.
 *
 * Five roles do the work, each one conversation that stays open: the census
 * finds the needs and what depends on what, the lead of an area takes them on and
 * says what is merged, a worker does one item from start to end, a reviewer checks
 * it, and where a run has several areas a chief of staff sees to the whole. All
 * else is done by program.
 *
 * An item moves pool → writing → its lead → merge queue → merged, or to the
 * ledger as blocked, or back to the pool on its kept branch. What a run knows is
 * in ./run.ts; ./lifecycle.ts moves an item, and the rounds are ./census.ts,
 * ./merging.ts or ./delivering.ts, and ./closing.ts. `dispatch` (./dispatch.ts)
 * runs whenever something finished and fills every free place: there are no
 * waves.
 *
 * Where the run was given the project's commands (`merge`), finished branches
 * go into the target branch at once after a quick check, and the complete
 * suites follow there (./trunk.ts). What breaks them is taken out again and
 * goes back to its worker.
 */
import type { HostSteps } from "../core/engine.js";
import { every } from "../pulse.js";
import { carryOn } from "./carry-on.js";
import { chief as chiefOf } from "./chief.js";
import { census } from "./census.js";
import { closing } from "./closing.js";
import { control } from "./control.js";
import { delivering } from "./delivering.js";
import { RENEW_MIN } from "./demand.js";
import { dispatcher } from "./dispatch.js";
import { HEALTH_MIN, runHealthCheck } from "./health.js";
import { lastly } from "./lastly.js";
import { lifecycle } from "./lifecycle.js";
import { landings } from "./merged.js";
import { merging } from "./merging.js";
import { type LoopDeps, openRun, type Run } from "./run.js";
import { nextSize, WINDOW_MIN } from "./throttle.js";

export async function runLoop(steps: HostSteps, deps: LoopDeps): Promise<unknown> {
  const run = await openRun(steps, deps);
  if ("stopped" in run) return run.stopped;
  const { state, signal, running, next } = run;
  const items = lifecycle(run);
  const last = lastly(run);
  const shared = landings(run, items);
  const merges = merging(run, items, shared, last);
  const chief = chiefOf(run, items);
  const dispatch = dispatcher(run, items, { census: census(run, items), merging: merges, ...delivering(run, items, shared), ...closing(run, chief, last) });
  await carryOn(run, items, shared, merges);
  control(run, items, steps);

  const before = await deps.finisher.untracked();
  chief.change?.start();
  run.spawn(chief.open());
  const steady = pace(run);
  const healthy = every(HEALTH_MIN, () => runHealthCheck(run, last));
  const minding = chief.mind();
  const renewing = every(run.demand.shared ? RENEW_MIN : 0, () => run.demand.renew());
  try {
    for (;;) {
      signal.throwIfAborted();
      if (state.broken !== undefined) throw state.broken.error;
      dispatch();
      chief.change?.observe();
      if (running.size === 0) {
        if (state.draining) steps.cancel("ended after its steps");
        else if (!state.paused || state.halt !== undefined) break;
      }
      await next();
    }
  } catch (error) {
    // Cancelled or crashed: wait for in-flight workers, then sweep already-ended items, ephemeral trunk trees/logs, checkout intermediates, and flush backlog (keeping unfinished items intact for carryOn).
    await Promise.allSettled(running);
    await last.finishInterrupted(before);
    throw error;
  } finally {
    steady();
    healthy();
    renewing();
    minding();
    await chief.change?.close();
  }

  // It ended before its bookkeeping did: the person hears why all the same.
  if (run.settled.length > state.reviewed && !["fatal_env", "no_answers"].includes(state.halt ?? "")) await chief.round([], true);
  await last.finishRun(before);
  return resultOf(run);
}

/** Fits the number of agents to what the model service can serve; returns how to stop that. */
function pace({ deps, state, settings: { agents }, places, calls, journal, log, fact, wake }: Run): () => void {
  // The run's own number of agents is a ceiling: when the model service cannot serve them all, fewer get more done.
  // Falls back to per-run step-level counters when the provider does not emit `tack/model-request`.
  const sample = () => deps.traffic?.() ?? calls.traffic();
  let seen = { ...sample(), finished: calls.finished, last: 0 };
  let crowded: number | undefined;
  return every(WINDOW_MIN, async () => {
    if (state.paused || state.draining) return;
    const now = sample();
    const window = { served: now.served - seen.served, lost: now.lost - seen.lost, finished: calls.finished - seen.finished };
    const size = nextSize({ size: places.size, limit: agents, ...window, finishedBefore: seen.last, crowded, silent: calls.silent });
    seen = { ...now, finished: calls.finished, last: window.finished };
    if (size === places.size) return;
    if (size < places.size) crowded = places.size;
    log(`agents at once: ${places.size} → ${size} of at most ${agents} (${window.lost} of ${window.lost + window.served} model requests got no answer in ${WINDOW_MIN} min, ${window.finished} steps finished)`);
    places.resize(size);
    journal.write({ e: "places", size });
    fact({ fact: "places", size });
    wake();
  });
}

/** What the run says at its end. */
function resultOf({ state, settings, ground, trunk, branch, usable, where, calls, rounds, pool, parked, depsGraph, mergeQueue, breakers, knownRed, untested, proposed, regressions, of, landed, skipped }: Run) {
  const { deliver, auditSample } = settings;
  const dependencies = depsGraph.snapshot();
  return {
    /** What the chief of staff said last. */
    report: state.report?.text,
    status: state.halt ?? state.stopPolicy ?? state.dry ?? "max_waves",
    stop_policy: state.stopPolicy,
    fatal_error: state.fatalError,
    ...(Object.keys(dependencies).length > 0 && { dependencies }),
    target: settings.target,
    branch,
    deliver,
    backends: usable.map((b) => ({ name: b.name, where: where(b) })),
    compute: ground.remote.length > 0 ? { cluster: settings.compute.cluster } : null,
    waves: rounds.census,
    merge_rounds: rounds.merge,
    landed: landed(),
    /** Why the target branch took no more merges, when that is so. */
    ...(state.refusal !== undefined && mergeQueue.length + breakers.length > 0 && { merge_refused: state.refusal.why }),
    /** What the complete suites say: the last commit that passed them all, how the target branch stands, and what is merged and unproven. */
    suites: trunk === undefined ? null : { last_green: state.greenAt ?? null, target: state.head === state.greenAt ? "green" : state.passed === false || knownRed.size > 0 ? "red" : "untested", unproven: [...untested.keys()] },
    /** What others committed to the target branch themselves meanwhile: nothing here had checked it. */
    ...(state.outside.length > 0 && { outside: state.outside }),
    handed_over: of("handed_over").map(({ slug, wave, note }) => ({ slug, wave, branch: note.branch, why: note.why, closes: note.closes, evidence: note.evidence })),
    blocked: of("blocked").map(({ slug, wave, note }) => ({ slug, wave, why: note.why, branch: note.branch })),
    unfinished: [
      ...mergeQueue.map(({ task, done }) => ({ slug: done.slug, branch: done.branch ?? null, attempt: task.retry?.attempt ?? 0, why: `green, waits for its merge${state.refusal === undefined ? "" : `: ${state.refusal.why}`}` })),
      ...[...pool, ...[...parked.values()].map((entry) => entry.task)].map(({ item: { slug }, retry }) => ({ slug, branch: retry?.branch ?? null, attempt: retry?.attempt ?? 0, why: retry?.why ?? "not started" })),
    ],
    /** Nobody began these: what they build on is not merged. The next census brings that in first. */
    ...(skipped().length > 0 && { skipped: skipped() }),
    gaps_remaining: state.lastGaps,
    // For a person to read after the fact: the landed items something was held against, those that needed most repair, then the newest.
    audit: of("merged")
      .map(({ slug, wave, note }) => ({ slug, wave, branch: note.branch, closes: note.closes, repairs: note.repairs ?? 0, evidence: note.evidence, speed: note.speed, decision: note.decision }))
      .sort((a, b) => Number(b.decision !== undefined) - Number(a.decision !== undefined) || b.repairs - a.repairs || b.wave - a.wave)
      .slice(0, auditSample),
    proposed,
    regressions,
    agents_used: calls.used,
    /** What the last stage could not remove, and why. */
    left_on_disk: state.unswept,
    ledger: settings.ledger,
  };
}
