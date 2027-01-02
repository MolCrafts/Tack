/**
 * What a person tells a run that is going: more items, a pause, and how it is
 * to end. A pause and an end after the steps under way are the same to
 * the agents: nobody gets a place (./places.ts).
 */
import type { HostSteps } from "../core/engine.js";
import type { Lifecycle } from "./lifecycle.js";
import type { Run } from "./run.js";
import type { PauseMode, StopPolicy } from "./types.js";

/** How long the steps under way may take when a run ends after them. */
const END_PATIENCE = 15 * 60_000;

const STOPS: Record<StopPolicy, string> = {
  immediate: "stopping immediately",
  after_steps: "stopping after in-flight steps finish",
  after_items: "stopping after current items finish",
  after_queue: "stopping after queued items finish",
};

export function control({ state, busy, trunk, places, running, journal, signal, log, fact, wait, deps, wake }: Run, { add }: Lifecycle, steps: HostSteps): void {
  /** Freezes everything that would begin; without a mode, it goes on. */
  function pause(mode?: PauseMode): void {
    state.paused = mode !== undefined;
    if (state.paused) places.hold();
    else if (!state.draining) places.open();
    fact({ fact: "control", paused: state.paused, pauseMode: mode, stopPolicy: state.stopPolicy });
    wake();
  }

  function stop(policy: StopPolicy): void {
    state.stopPolicy = policy;
    journal.write({ e: "stop_policy", policy });
    log(`stop policy set to ${policy}`);
    if (policy === "immediate") steps.cancel("cancelled");
    else if (policy === "after_steps") return end();
    // What was begun, or also what is queued, goes on; no census comes any more.
    else state.dry = policy;
    pause();
  }

  /** The steps under way, and a merge by program, finish; then the run is cut off, to be carried on. */
  function end(): void {
    if (state.draining) return;
    state.draining = true;
    state.stopPolicy ??= "after_steps";
    places.hold();
    pause();
    log(`ending: ${underWay()} steps are under way and finish first, none starts`);
    void finished().catch(() => undefined);
  }
  const underWay = () => places.size - places.free;

  async function finished(): Promise<void> {
    const merged = async () => {
      while (trunk !== undefined && busy.merge) await Promise.race(running);
    };
    // One long step may not keep all other places empty: what it did stays in its worktree, and it is taken over there.
    const inTime = new AbortController();
    const late = deps.wait(END_PATIENCE, AbortSignal.any([signal, inTime.signal])).then(() => log(`ending: ${underWay()} steps take too long and are taken over when the run is carried on`), () => undefined);
    await Promise.race([Promise.all([places.empty(), merged()]), late]);
    inTime.abort();
    // What the last answers lead to (a journal line, a look at the repository) takes a moment.
    await wait(5_000);
    steps.cancel("ended after its steps");
  }

  steps.receive((message) => {
    switch (message.kind) {
      case "add":
        return add(message.items);
      case "pause": {
        const { mode = "after_steps" } = message;
        pause(mode);
        log(`paused (${mode}): no new steps or dispatches until resumed`);
        return `paused (${mode})`;
      }
      case "unpause":
        if (!state.paused) return "run is not paused";
        pause();
        log("resumed from pause");
        return "resumed";
      case "stop":
        stop(message.policy);
        return STOPS[message.policy];
    }
  });
  if (deps.stop !== undefined) stop(deps.stop);
  if (steps.ending.aborted) end();
  else steps.ending.addEventListener("abort", end, { once: true });
}
