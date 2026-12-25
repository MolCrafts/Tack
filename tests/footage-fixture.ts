/** A swarm for the Footage tests: an autodev run of any size, told to a real record the way the plugins tell it. */
import type { Activity } from "@tack/devkit";

export const SESSION = "session-1";
const STEPS = ["Research", "Implement", "Verify", "Review", "Simplify"] as const;
const MINUTES: Record<string, number> = { Research: 18, Implement: 42, Verify: 24, Review: 14, Simplify: 9 };

/** The same numbers every time. */
function dice(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

/** `items` work items on `places` places, `hours` into the run at `now`. */
export function swarmOf<F extends { record(said: Activity): void }>(items: number, places: number, now: number, footage: F): F {
  const said: Activity[] = [];
  const tell = (activity: Activity & { at: number }): void => void (activity.at <= now && said.push(activity));
  const random = dice(7);
  const began = now - 6 * 3600_000;
  const min = 60_000;
  const run = "run-1";
  tell({ id: `${SESSION}/call-1`, kind: "tool", name: "autodev_run", plugin: "autodev", agent: SESSION, at: began - 2000 });
  tell({ id: run, kind: "run", name: "autodev: solver", plugin: "autodev", session: SESSION, parent: `${SESSION}/call-1`, step: "Setup,Census,Research,Implement,Verify,Review,Optimize,Simplify,Merge,Wrap up", size: places, at: began });
  tell({ id: `${SESSION}/call-1`, kind: "tool", outcome: "ok", at: began + 1000 });
  for (let n = 0; n < 4; n += 1) {
    tell({ id: `${SESSION}/c${n}`, kind: "tool", name: "compute_status", plugin: "compute", agent: SESSION, at: began + n * 70 * min });
    tell({ id: `${SESSION}/c${n}`, kind: "tool", outcome: n === 2 ? "failed" : "ok", at: began + n * 70 * min + 900 });
  }
  const census = (at: number, n: number): void => {
    tell({ id: `census-${n}`, kind: "agent", name: `census-w${n}`, run, parent: run, step: "Census", at });
    tell({ id: `census-${n}`, kind: "agent", outcome: "ok", at: at + 12 * min });
  };
  for (let n = 0; n < 7; n += 1) census(began + n * 58 * min, n + 1);

  // Each place takes the next item as soon as it is free.
  const free = Array.from({ length: places }, (_, n) => began + 12 * min + n * 9000 * (100 / places));
  let merges = began + 60 * min;
  for (let n = 0; n < items; n += 1) {
    const lane = free.indexOf(Math.min(...free));
    let at = free[lane]!;
    if (at > now) break;
    const slug = `item-${n + 1}`;
    const item = `${run}/${slug}`;
    const work = { id: item, kind: "item", name: slug, run, parent: run } as const;
    tell({ ...work, step: "Research", at });
    const sentBack = random() < 0.3;
    const path = sentBack ? ["Research", "Implement", "Verify", "Implement", "Verify", "Review", "Simplify"] : [...STEPS];
    let failed = false;
    path.forEach((step, k) => {
      const wait = random() < 0.35 ? random() * 9 * min : 0;
      if (wait > 0) tell({ ...work, step, at });
      at += wait;
      const id = `${slug}-${k}`;
      const long = MINUTES[step]! * min * (0.5 + random());
      const fix = step === "Implement" && k > 1;
      tell({ id, kind: "agent", name: `${fix ? "repair" : step.toLowerCase()}-${slug}`, run, item, parent: item, step, plugin: "codex", at });
      const calls = items > 1000 ? 2 : 14;
      for (let c = 0; c < calls; c += 1) {
        const when = at + (long * (c + random())) / calls;
        const job = c % 5 === 4;
        const lasts = (long / calls) * random() * 0.8;
        const call = { id: `${id}/${c}`, agent: id, kind: job ? "job" : "command", name: job ? "molq" : ["rg", "sed", "git", "cargo"][c % 4]! } as const;
        tell({ ...call, at: when });
        if (when + lasts < at + long) tell({ ...call, outcome: random() < 0.05 ? "failed" : "ok", at: when + lasts });
        if (step === "Implement" && c % 3 === 0) tell({ id: `${id}/f${c}`, agent: id, kind: "file", name: "update", outcome: "ok", ms: 0, at: when });
      }
      at += long;
      tell({ id, kind: "agent", outcome: "ok", at });
    });
    if (random() < 0.05) failed = true;
    if (failed) tell({ ...work, outcome: "failed", at });
    else {
      tell({ ...work, step: "Merge", at });
      // One merge at a time, and in the last hour it is too slow.
      merges = Math.max(merges, at) + (now - merges < 80 * min ? 3 * min : 0.3 * min) * (64 / places);
      tell({ id: `merge-${n}`, kind: "agent", name: `deliver-${n}`, run, parent: run, step: "Merge", at: merges - 0.3 * min });
      tell({ id: `merge-${n}`, kind: "agent", outcome: "ok", at: merges });
      tell({ ...work, step: "Merge", outcome: "ok", at: merges });
    }
    free[lane] = at;
  }
  for (const activity of said.toSorted((a, b) => a.at! - b.at!)) footage.record(activity);
  return footage;
}
