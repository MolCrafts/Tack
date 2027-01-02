/**
 * What makes a run go at full strength and survive: every place stays taken
 * while there is work, a run cut off anywhere is carried on without doing a
 * finished step or a merge twice, a service that is down costs no item an
 * attempt, and the repository itself says what landed.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { schemas } from "../../packages/spur/src/loop/schemas.ts";
import { strictSchema } from "../../packages/codex/src/strict-schema.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUT_OFF } from "../../packages/spur/src/loop/calls.ts";
import { type Repository, repository } from "../../packages/spur/src/loop/git.ts";
import { hasJournal, Journal, journalPath } from "../../packages/spur/src/loop/journal.ts";
import { Places, rankOf } from "../../packages/spur/src/loop/places.ts";
import { setUp } from "../../packages/spur/src/loop/setup.ts";
import type { Args } from "../../packages/spur/src/loop/settings.ts";
import { DECIDED } from "../../packages/spur/src/loop/types.ts";
import { happy, ITEM, mattersOf, NO_GIT, type Reply, REVIEWED, runSpur, settingsOf } from "../spur-loop.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "spur-resume-"));
  dirs.push(dir);
  return dir;
};

/** What a lead that rules like the one of happy() says, but for the matters `say` has another word for: null is no ruling. */
const ruling = (say: (matter: { id: string; kind: string }) => object | null | undefined) => (prompt: string) => ({
  rulings: mattersOf(prompt).flatMap((matter) => {
    const said = say(matter);
    return said === null ? [] : [{ id: matter.id, decision: matter.kind === "merge" ? "accept" : "go_on", text: "", ...said }];
  }),
});
/** The CPU path takes this long; the reference takes 8 s. */
const taking = (t_s: number) => ({ ...REVIEWED, backends: REVIEWED.backends.map((one) => ({ ...one, t_s })) });

/** A repository and its agents: branches appear with Implement and land with Deliver, whoever hears about it. */
function world(slugs: string[]) {
  const merged = new Set<string>();
  const merges: string[] = [];
  const own = (label: string) => slugs.find((slug) => label.split("-").includes(slug));
  const git: Repository = { ...NO_GIT, contains: async (_target, branch) => merged.has(branch), changed: async () => [] };
  const base = happy({
    census: () => {
      const open = slugs.filter((slug) => !merged.has(`spur/${slug}`));
      return { gaps_remaining: open.length, items: open.map((slug) => ({ ...ITEM, slug })), summary: "" };
    },
    deliver: (prompt) => {
      const mine = slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`));
      for (const slug of mine.filter((one) => !merged.has(`spur/${one}`))) {
        merges.push(slug);
        merged.add(`spur/${slug}`);
      }
      return { status: "ok", summary: "", merged: mine, failed: [] };
    },
  });
  const reply: Reply = (prompt, label) => {
    const answer = base(prompt, label);
    // One of them has something to repair, and one is too slow where a speed is asked for, so that the rounds are cut and carried on too.
    if (label === "review-b") return { ...REVIEWED, problems: [{ title: "odd electrons", kind: "broken", where: "f:1", evidence: "$ run\nnan", expected: "E" }] };
    if (label === "review-c") return taking(80);
    return label.startsWith("impl-") ? { ...(answer as object), branch: `spur/${own(label)}`, worktree_path: `/w/${own(label)}` } : answer;
  };
  return { git, merges, reply };
}

describe("carrying a run on", () => {
  const slugs = ["a", "b", "c"];

  it.each([
    ["with rounds for speed", { oracle: "pyscf", backends: ["cpu"], max_waves: 2, agents: 3 }, 4],
    ["with nothing held to a speed", { max_waves: 2, agents: 3 }, 2],
  ])("loses nothing and repeats nothing, wherever the run was cut off, %s", async (_name, ARGS, repairs) => {
    const whole = world(slugs);
    const { labels } = await runSpur(ARGS, whole.reply, { repository: whole.git });
    // A worker and a reviewer each, the rounds between them, and those who serve the run.
    expect(labels.filter((label) => /^(impl|review|repair)-/.test(label))).toHaveLength(6 + repairs);
    const total = labels.length;
    // Cut at every agent call, once before the agent did its work and once after it, with the answer lost.
    for (const lost of [false, true]) {
      for (let at = 1; at <= total; at += 1) {
        const dir = scratch();
        const w = world(slugs);
        const abort = new AbortController();
        let n = 0;
        const answered = new Set<string>();
        const first = Journal.open("one", { dir, args: ARGS });
        const cut: Reply = async (prompt, label) => {
          n += 1;
          if (n === at && !lost) abort.abort("restart");
          abort.signal.throwIfAborted();
          const answer = await w.reply(prompt, label);
          if (n === at) abort.abort("restart");
          abort.signal.throwIfAborted();
          answered.add(label);
          return answer;
        };
        const end = await runSpur(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal }).then(() => "ended", (error: unknown) => error);
        first.close();
        // How the calls interleave moves the count by one or two: this run was over before.
        if (!abort.signal.aborted) continue;
        expect(end).toBe("restart");

        const second = Journal.open("two", { dir, from: "one", args: ARGS });
        const rest = await runSpur(ARGS, w.reply, { journal: second, repository: w.git });
        second.close();
        const where = `cut at call ${at} of ${total}${lost ? ", answer lost" : ""}`;
        expect([where, [...rest.value.landed].sort(), rest.value.blocked, rest.value.unfinished]).toEqual([where, slugs, [], []]);
        expect([where, [...w.merges].sort()]).toEqual([where, slugs]);
        const steps = (label: string) => !/^(census|deliver)-/.test(label);
        expect([where, rest.labels.filter((label) => steps(label) && answered.has(label))]).toEqual([where, []]);
      }
    }
  });

  const ARGS = { max_waves: 2, agents: 3 };

  it("ends after the steps under way: every answer is kept, and the run that carries on takes over no half-done step", async () => {
    const whole = world(slugs);
    const total = (await runSpur(ARGS, whole.reply, { repository: whole.git })).calls.length;
    for (let at = 1; at <= total; at += 1) {
      const dir = scratch();
      const w = world(slugs);
      const [abort, ending] = [new AbortController(), new AbortController()];
      let [begun, answered] = [0, 0];
      const first = Journal.open("one", { dir, args: ARGS });
      const slow: Reply = async (prompt, label) => {
        begun += 1;
        if (begun === at) ending.abort();
        await new Promise((next) => setTimeout(next, 1));
        abort.signal.throwIfAborted();
        answered += 1;
        return w.reply(prompt, label);
      };
      const end = await runSpur(ARGS, slow, { journal: first, repository: w.git, signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason) }).then(() => "ended", (error: unknown) => error);
      first.close();
      if (!ending.signal.aborted) continue;
      expect([at, end, answered]).toEqual([at, "ended after its steps", begun]);

      const second = Journal.open("two", { dir, from: "one", args: ARGS });
      const rest = await runSpur(ARGS, w.reply, { journal: second, repository: w.git });
      second.close();
      expect([at, [...rest.value.landed].sort(), [...w.merges].sort()]).toEqual([at, slugs, slugs]);
      expect([at, rest.calls.filter((call) => call.prompt.startsWith(CUT_OFF)).map((call) => call.label)]).toEqual([at, []]);
    }
  });

  it("does not wait for ever for a long step when it ends: the next run takes that one over", async () => {
    const dir = scratch();
    const w = world(["a", "b"]);
    const [abort, ending] = [new AbortController(), new AbortController()];
    const first = Journal.open("one", { dir });
    const long: Reply = (prompt, label) => {
      if (label !== "impl-a") return w.reply(prompt, label);
      ending.abort();
      return new Promise((_, stop) => abort.signal.addEventListener("abort", () => stop(new Error("cut off"))));
    };
    await expect(runSpur(ARGS, long, { journal: first, repository: w.git, signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason), impatient: true })).rejects.toBe("ended after its steps");
    first.close();

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur(ARGS, w.reply, { journal: second, repository: w.git });
    second.close();
    expect([...rest.value.landed].sort()).toEqual(["a", "b"]);
    expect(rest.calls.find((call) => call.label === "impl-a")!.prompt.startsWith(CUT_OFF)).toBe(true);
  });

  it("tells the next agent that one was cut off on this step, and takes the last word of a torn journal", async () => {
    const dir = scratch();
    const w = world(["a"]);
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    const cut: Reply = (prompt, label) => {
      if (label === "impl-a") abort.abort("restart");
      abort.signal.throwIfAborted();
      return w.reply(prompt, label);
    };
    await expect(runSpur(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    appendFileSync(journalPath(dir, "one"), '{"e":"answer","key":"a/0/impl-a","val');

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur(ARGS, w.reply, { journal: second, repository: w.git });
    second.close();
    expect(rest.logs[0]).toMatch(/^target this repository, /);
    expect(rest.logs.find((line) => line.startsWith("carrying on"))).toBe("carrying on: 0 merged before, 1 items go on where they were: a");
    expect(rest.calls.find(({ label }) => label === "impl-a")!.prompt.startsWith(CUT_OFF)).toBe(true);
    expect(rest.calls.filter((call) => call.prompt.startsWith(CUT_OFF))).toHaveLength(1);
    expect(rest.value.landed).toEqual(["a"]);
    // The second run's journal holds everything: it can be cut off and carried on in its turn.
    const third = Journal.open("three", { dir, from: "two" });
    expect(third.past()).toMatchObject({ open: [], settled: [{ slug: "a", outcome: "merged" }] });
    third.close();
  });

  it("has the very agent that was cut off go on, once, and only where its engine still runs", async () => {
    const dir = scratch();
    const w = world(["a"]);
    const abort = new AbortController();
    const worker = { child: "c-impl", engine: "codex" };
    const first = Journal.open("one", { dir });
    // It had started when Tack stopped.
    const cut: Reply = (prompt, label) => {
      if (label === "impl-a") {
        first.write({ e: "agent", key: "a/0/impl-a", worker });
        abort.abort("restart");
      }
      abort.signal.throwIfAborted();
      return w.reply(prompt, label);
    };
    await expect(runSpur(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    let silent = 1;
    const rest = await runSpur(ARGS, (prompt, label) => (label === "impl-a" && silent-- > 0 ? null : w.reply(prompt, label)), { journal: second, repository: w.git });
    second.close();
    // It gave no answer: the next one is a new agent, told what it takes over.
    expect(rest.calls.filter(({ label }) => label === "impl-a").map(({ opts }) => opts.resume)).toEqual([worker, undefined]);
    expect(rest.calls.filter(({ opts }) => opts.resume !== undefined)).toHaveLength(1);
    expect(rest.value.landed).toEqual(["a"]);
  });

  it("asks again what judged other code: a word on the branch from before it was repaired anew does not count", async () => {
    const dir = scratch();
    const w = world(["a"]);
    const slow: Reply = (prompt, label) => (label === "review-a" ? taking(80) : w.reply(prompt, label));
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    // Everything but its merge is done when the run is stopped; carried on, it is held to a speed that it misses.
    const cut: Reply = (prompt, label) => {
      if (label.startsWith("deliver-")) abort.abort("restart");
      abort.signal.throwIfAborted();
      return slow(prompt, label);
    };
    await expect(runSpur({ ...ARGS, backends: ["cpu"] }, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runSpur({ ...ARGS, target_branch: "next", backends: ["cpu", "cuda"], oracle: "pyscf" }, slow, { journal: second, repository: w.git });
    second.close();
    expect(rest.logs[0]).toContain("merge into next");
    expect(rest.labels.filter((label) => label.endsWith("-a") || label.includes("-a-"))).toEqual(["repair-a-r1", "review-a-r1"]);
    // Its lead had accepted the branch as it was before that repair.
    expect(rest.calls.filter(({ label }) => label.startsWith("lead-")).flatMap(({ prompt }) => mattersOf(prompt)).map(({ kind }) => kind)).toEqual(["merge"]);
    expect(rest.value.landed).toEqual(["a"]);
  });

  it("keeps an item set aside across a restart until what it waits for is merged, and one that was to be decided until it is", async () => {
    const dir = scratch();
    const w = world(["gw", "asks", "solver"]);
    const args = { ...ARGS, max_waves: 9, agents: 4 };
    let census = 0;
    const waiting: Reply = (prompt, label) => {
      if (label.startsWith("census-")) return { gaps_remaining: 1, summary: "", items: ((census += 1) === 1 ? ["gw", "asks"] : census === 2 ? ["solver"] : []).map((slug) => ({ ...ITEM, slug })) };
      const at = { branch: `spur/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      if (label.startsWith("lead-")) return ruling(({ kind }) => (kind === "stuck" ? null : undefined))(prompt);
      if (label === "impl-asks" && !prompt.includes(DECIDED)) return { status: "blocked", summary: "name undecided", waits_for: ["owner"], ...at };
      if (label === "impl-gw" && !w.merges.includes("solver")) return { status: "blocked", summary: "needs the loop", waits_for: ["solver"], ...at };
      return w.reply(prompt, label);
    };
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    const cut: Reply = (prompt, label) => {
      if (label === "impl-solver") abort.abort("restart");
      abort.signal.throwIfAborted();
      return waiting(prompt, label);
    };
    await expect(runSpur(args, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    expect(second.past().open.map(({ item, on }) => [item.slug, on]).sort()).toEqual([["asks", ["owner"]], ["gw", ["solver"]], ["solver", undefined]]);
    const asked: string[] = [];
    const answering: Reply = (prompt, label) => {
      if (label.startsWith("lead-")) return ruling(({ kind }) => (kind === "stuck" ? { text: "call it mp2" } : undefined))(prompt);
      if (label === "impl-asks") asked.push(prompt);
      return waiting(prompt, label);
    };
    const rest = await runSpur(args, answering, { journal: second, repository: w.git });
    expect(second.past().open).toEqual([]);
    second.close();
    // Its agent reads what was decided.
    expect(asked[0]).toContain(`${DECIDED}call it mp2`);
    expect(rest.logs).toContain("gw: goes on, solver merged");
    // The step that was set aside is done again; and waiting was no attempt.
    expect(rest.calls.filter((call) => call.label === "impl-gw").map((call) => /GO ON WITH gw on its branch (\S+),/.exec(call.prompt)?.[1])).toEqual(["spur/gw"]);
    expect(rest.facts.items.gw).toMatchObject({ state: "merged", attempt: 1 });
    expect(w.merges.indexOf("solver")).toBeLessThan(w.merges.indexOf("gw"));
    expect([...rest.value.landed].sort()).toEqual(["asks", "gw", "solver"]);
    expect(rest.value.unfinished).toEqual([]);
  });

  it("goes on with an item's attempts, and refuses what it cannot carry on", async () => {
    const dir = scratch();
    expect(hasJournal(dir, "one")).toBe(false);
    expect(() => Journal.open("two", { dir, from: "one" })).toThrow(/ENOENT/);
    expect(() => Journal.open("two", { from: "one" })).toThrow(/persist is off/);
    expect(() => journalPath(dir, "../board")).toThrow(/not a run id/);

    const w = world(["a"]);
    const slow: Reply = (prompt, label) => (label.startsWith("review-") ? taking(80) : label.startsWith("lead-") ? ruling(({ kind }) => (kind === "stuck" ? { text: "another layout" } : undefined))(prompt) : w.reply(prompt, label));
    const first = Journal.open("one", { dir });
    const abort = new AbortController();
    const args = { ...ARGS, max_waves: 9, oracle: "pyscf", backends: ["cpu"], max_item_attempts: 4 };
    let begun = 0;
    await expect(
      runSpur(args, (prompt, label) => {
        if (label === "impl-a" && (begun += 1) === 3) abort.abort("restart");
        abort.signal.throwIfAborted();
        return slow(prompt, label);
      }, { journal: first, repository: w.git, signal: abort.signal }),
    ).rejects.toBe("restart");
    first.close();
    const second = Journal.open("next", { dir, from: "one" });
    const rest = await runSpur(args, slow, { journal: second, repository: w.git });
    second.close();
    // Two attempts before the restart, two after it.
    expect(rest.labels.filter((label) => label === "impl-a")).toHaveLength(2);
    expect(rest.facts.items.a).toMatchObject({ state: "blocked", attempt: 4 });
    expect(rest.value.blocked).toMatchObject([{ slug: "a", why: expect.stringContaining("(given up: another layout)") }]);
  });
});

describe("places", () => {
  it("gives a free place to what matters most, in the order asked among equals", async () => {
    const places = new Places(1);
    const order: string[] = [];
    await places.take(rankOf("Implement"));
    const asked = ["Implement", "Review", "Deliver", "Implement 2", "Census", "Lead"].map((phase) => places.take(rankOf(phase.replace(" 2", ""))).then(() => void order.push(phase)));
    for (let i = 0; i < asked.length; i += 1) {
      places.give();
      await new Promise((next) => setTimeout(next, 0));
    }
    await Promise.all(asked);
    expect(order).toEqual(["Deliver", "Lead", "Census", "Review", "Implement", "Implement 2"]);
    places.give();
    expect(places.free).toBe(1);
  });

  it("keeps every agent of the run at work while there is something to do", async () => {
    // A clock of our own: each agent takes as long as its step usually does, and the next to end is let go.
    const minutes: Record<string, number> = { impl: 35, review: 18, repair: 10, census: 14, deliver: 7, chief: 4, lead: 2 };
    const due: { at: number; go(): void }[] = [];
    let now = 0;
    let live = 0;
    let used = 0;
    let from: number | undefined;
    let last = 0;
    let planned = 0;
    let n = 0;
    const agents = 24;
    const items = 240;
    const base = happy({
      census: (prompt) => {
        const wanted = Math.min(Number(/Pick at most (\d+) items/.exec(prompt)![1]), items - n);
        return { gaps_remaining: items - n, summary: "", items: Array.from({ length: wanted }, () => ({ ...ITEM, slug: `i${n++}`, area: n % 2 ? "x" : "y" })) };
      },
      deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"(i\d+)"/g)].map((m) => m[1]!), failed: [] }),
    });
    const reply: Reply = async (prompt, label) => {
      live += 1;
      await new Promise<void>((go) => due.push({ at: now + (minutes[label.split("-")[0]!] ?? 5) * (0.6 + ((due.length * 7919 + label.length * 31) % 80) / 100), go }));
      live -= 1;
      const answer = await base(prompt, label);
      if (label.startsWith("impl-")) return { ...(answer as object), branch: `spur/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      return answer;
    };
    let over = false;
    const run = runSpur({ max_waves: 100, agents, areas: ["x", "y"] }, reply).finally(() => (over = true));
    while (!over) {
      await new Promise((next) => setImmediate(next));
      const next = due.sort((a, b) => a.at - b.at).shift();
      if (next === undefined) continue;
      expect(live).toBeLessThanOrEqual(agents);
      // From the first item written until the last one is taken there is always enough to do.
      if (from !== undefined && planned < items) {
        used += live * (next.at - now);
        last = next.at;
      }
      now = next.at;
      next.go();
      await new Promise((tick) => setImmediate(tick));
      planned = n;
      if (from === undefined && live === agents) from = now;
    }
    const { value } = await run;
    expect(value.landed).toHaveLength(items);
    expect(used / (agents * (last - from!))).toBeGreaterThan(0.98);
  });
});

describe("a service that does not answer", () => {
  const files = ["a", "b"];

  it("asks again, and an item goes on at that step without losing an attempt", async () => {
    const w = world(files);
    let dead = 0;
    const run = await runSpur({ max_waves: 1, agents: 2, max_item_attempts: 1 }, (prompt, label) => {
      if (label === "review-a" && dead < 5) return ((dead += 1), null);
      return w.reply(prompt, label);
    }, { repository: w.git });
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.labels.filter((label) => label === "impl-a")).toHaveLength(1);
    expect(run.labels.filter((label) => label === "review-a")).toHaveLength(6);
    expect(run.logs).toContain("a: no answer at review; it goes on there");
    expect(run.logs.some((line) => line.includes("(attempt"))).toBe(false);
  });

  it("leaves one item to a person when only its step never answers", async () => {
    const others = ["b", "c", "d", "e", "f", "g"];
    const w = world(["a", ...others]);
    const run = await runSpur({ max_waves: 1, agents: 4, research_ahead: 3 }, async (prompt, label) => {
      if (label === "review-a") return null;
      await new Promise((next) => setTimeout(next, 2));
      return w.reply(prompt, label);
    }, { repository: w.git });
    expect([...run.value.landed].sort()).toEqual(others);
    expect(run.value.blocked).toMatchObject([{ slug: "a", why: "no agent answered at review, 4 times", branch: "spur/a" }]);
  });

  it("stops with everything kept when nobody answers any more, and pauses longer and longer before that", async () => {
    const w = world(files);
    const journal = Journal.open("one");
    let down = false;
    const run = await runSpur({ max_waves: 1, agents: 2 }, (prompt, label) => {
      if (label.startsWith("review-")) down = true;
      if (down) throw new Error("503 overloaded");
      return w.reply(prompt, label);
    }, { repository: w.git, journal });
    expect(run.value).toMatchObject({ status: "no_answers", landed: [], blocked: [] });
    expect(run.value.unfinished.map((one) => one.slug).sort()).toEqual(["a", "b"]);
    expect(Math.max(...run.pauses)).toBeGreaterThan(Math.min(...run.pauses));
    expect(journal.past().open).toHaveLength(2);
  });
});

describe("what the repository says", () => {
  it("counts a merge by the branch it reached, not by the report", async () => {
    const w = world(["a", "b"]);
    // The step merges both and dies before it answers: nothing is merged a second time.
    let died = false;
    const died1 = await runSpur({ max_waves: 1, agents: 2 }, (prompt, label) => {
      const answer = w.reply(prompt, label);
      if (label.startsWith("deliver-") && !died) return ((died = true), null);
      return answer;
    }, { repository: w.git });
    expect([...died1.value.landed].sort()).toEqual(["a", "b"]);
    expect(w.merges.sort()).toEqual(["a", "b"]);

    // It reports a merge that never happened: the branch is merged again, then goes back to its author.
    const never = await runSpur({ max_waves: 1, agents: 1, max_item_attempts: 1, target_branch: "dev" }, world(["a"]).reply, { repository: { ...NO_GIT, contains: async () => false } });
    expect(never.labels.filter((label) => label.startsWith("deliver-"))).toHaveLength(3);
    expect(never.logs).toContain("deliver-w1 calls a merged, but dev does not hold spur/a: it is merged again");
    expect(never.value).toMatchObject({ landed: [], blocked: [{ slug: "a" }] });
  });

  it("keeps an item's files taken by what its branch really changed", async () => {
    const w = world(["a", "c", "split-b"]);
    const item = (slug: string, touches: string[]) => ({ ...ITEM, slug, touches });
    // The census did not know that a would change core.cpp, but it did.
    const git: Repository = { ...w.git, changed: async (_target, branch) => (branch === "spur/a" ? ["src/core.cpp"] : []) };
    let asked = () => undefined as void;
    const again = new Promise<void>((done) => (asked = done));
    let census = 0;
    const slow: Reply = async (prompt, label) => {
      if (label.startsWith("census-")) {
        if ((census += 1) === 1) return { gaps_remaining: 1, summary: "", items: [item("a", ["src/a.cpp"]), item("c", ["src/c.cpp"])] };
        asked();
        return { gaps_remaining: 0, summary: "", items: [{ ...item("split-b", ["src/core.cpp"]), kind: "refactor" }] };
      }
      // c is merged and the next census is there while a is still looked at.
      if (label === "review-a") await again.then(() => new Promise((next) => setTimeout(next, 30)));
      return w.reply(prompt, label);
    };
    const run = await runSpur({ max_waves: 2, agents: 3 }, slow, { repository: git });
    expect(run.logs).toContain("waiting split-b: a is changing src/core.cpp");
    expect(run.logs.indexOf("merged a (round 1)")).toBeLessThan(run.logs.findIndex((line) => line.startsWith("writing split-b")));
  });

  /** A run cut off when a's branch was there and nobody had begun the other. */
  const cut = (other: object) => {
    const journal = Journal.open("one");
    journal.write({ e: "census", round: 1, gaps: 0 });
    journal.write({ e: "queued", item: { ...ITEM, slug: "a", continue_branch: "spur/a" } as never, round: 1 });
    journal.write({ e: "queued", item: { ...ITEM, ...other } as never, round: 1 });
    return journal;
  };
  const changing: Partial<Repository> = { changed: async (_target, branch) => (branch === "spur/a" ? ["src/core.cpp"] : []) };

  it("remembers after a cut which files a branch changed: nobody divides them before it is merged", async () => {
    const w = world(["a", "split-b"]);
    const reply: Reply = (prompt, label) => (label === "impl-split-b" ? { ...(w.reply(prompt, label) as object), branch: "spur/split-b", worktree_path: "/w/split-b" } : w.reply(prompt, label));
    const run = await runSpur({ max_waves: 1, agents: 3 }, reply, { repository: { ...w.git, ...changing }, journal: cut({ slug: "split-b", kind: "refactor", files: "src/core.cpp" }) });
    expect(run.logs).toContain("waiting split-b: a is changing src/core.cpp");
    expect(run.logs.indexOf("merged a (round 1)")).toBeLessThan(run.logs.findIndex((line) => line.startsWith("writing split-b")));
    expect([...run.value.landed].sort()).toEqual(["a", "split-b"]);
  });

  it("finishes only what was begun when it is carried on with that stop", async () => {
    const w = world(["a", "b"]);
    const run = await runSpur({ max_waves: 1, agents: 3 }, w.reply, { repository: { ...w.git, ...changing }, journal: cut({ slug: "b" }), stop: "after_items" });
    expect(run.value.landed).toEqual(["a"]);
    expect(run.labels).not.toContain("impl-b");
  });

  it("reads a real repository", async () => {
    const dir = scratch();
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "dev");
    git("commit", "-q", "--allow-empty", "-m", "one");
    git("switch", "-q", "-c", "spur/a");
    writeFileSync(join(dir, "é a.txt"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "two");
    const repo = repository(dir);
    expect(await repo.contains("dev", "spur/a")).toBe(false);
    expect(await repo.changed("dev", "spur/a")).toEqual(["é a.txt"]);
    git("switch", "-q", "dev");
    git("merge", "-q", "--no-ff", "-m", "m", "spur/a");
    expect(await repo.contains("dev", "spur/a")).toBe(true);
    expect(await repo.contains("the current branch", "spur/a")).toBeUndefined();
    expect(await repo.contains("dev", "spur/none")).toBeUndefined();
    expect(await repo.changed("--output=/tmp/x", "spur/a")).toBeUndefined();
    expect(await repository(join(dir, "nope")).contains("dev", "spur/a")).toBeUndefined();
  });
});

describe("carrying a run on after its last census", () => {
  const ARGS = { max_waves: 1, agents: 3 };

  it("gives an item its attempt when nobody had decided about it before", async () => {
    const dir = scratch();
    const undecided = happy({ impl: () => ({ status: "blocked", summary: "name undecided", waits_for: ["owner"], worktree_path: "/w", branch: "spur/df-mp2" }), "lead-": ruling(({ kind }) => (kind === "stuck" ? null : undefined)) });
    const first = Journal.open("one", { dir });
    expect((await runSpur(ARGS, undecided, { journal: first })).value).toMatchObject({ landed: [], unfinished: [{ slug: "df-mp2" }] });
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    expect((await runSpur(ARGS, happy({ "lead-": ruling(({ kind }) => (kind === "stuck" ? { text: "mp2" } : undefined)) }), { journal: second })).value).toMatchObject({ landed: ["df-mp2"], unfinished: [] });
    second.close();
  });

  it("looks at the machine anew, and keeps the branch it began on whatever is checked out now", async () => {
    const dir = scratch();
    let n = 0;
    const part = async (args: Args, on: string, cuda: boolean) => {
      const journal = Journal.open(`s${n + 1}`, { dir, ...(n > 0 && { from: `s${n}` }) });
      n += 1;
      const ground = await setUp({ settings: settingsOf({ compute: { enabled: false }, ...args }), cwd: dir, repository: { ...NO_GIT, current: async () => on }, journal, devices: async (name) => ({ device: name === "cpu" || cuda, toolchain: name === "cpu" || cuda }), log: () => undefined });
      journal.close();
      return "stopped" in ground ? ground.stopped : { branch: ground.branch, usable: ground.usableNames };
    };
    expect(await part({ backends: ["cuda"] }, "dev", false)).toMatchObject({ status: "blocked", summary: expect.stringContaining("not usable here: cuda") });
    // The same arguments: the device is there now.
    expect(await part({ backends: ["cuda"] }, "other", true)).toEqual({ branch: "dev", usable: ["cpu", "cuda"] });
    expect(await part({ backends: ["cpu"], target_branch: "next" }, "other", true)).toEqual({ branch: "next", usable: ["cpu"] });
  });

  it("gives it one attempt, not a new series of them", async () => {
    const dir = scratch();
    const red = happy({ review: () => ({ ...REVIEWED, status: "red", summary: "lint" }), "lead-": ruling(({ kind }) => (kind === "stuck" ? null : undefined)) });
    const first = Journal.open("one", { dir });
    expect((await runSpur(ARGS, red, { journal: first })).value.unfinished).toMatchObject([{ attempt: 1 }]);
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const run = await runSpur(ARGS, red, { journal: second });
    second.close();
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(1);
    expect(run.value.unfinished).toMatchObject([{ attempt: 2 }]);
  });

  it("writes to the ledger what was merged and not yet written down when it was cut off", async () => {
    const dir = scratch();
    const cwd = scratch();
    const args = { ...ARGS, target: "app", areas: [{ id: "a", name: "A" }, { id: "b", name: "B" }] };
    const items = [{ ...ITEM, area: "a" }];
    const book = join(cwd, ".tack", "spur", "ledgers", "app.md");
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    // The chief looks back before anything is written down.
    const cut = happy({ "chief-": () => (abort.abort("restart"), null) }, items);
    await expect(runSpur(args, cut, { journal: first, cwd, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    expect(readFileSync(book, "utf8")).not.toContain("df-mp2");
    const second = Journal.open("two", { dir, from: "one" });
    const run = await runSpur(args, happy({}, items), { journal: second, cwd });
    second.close();
    expect(readFileSync(book, "utf8")).toMatch(/## done\n\n- df-mp2 \(/);
    expect(run.value).toMatchObject({ landed: ["df-mp2"] });
  });

  it("reports what the earlier part did with every item, without counting it as merged now", async () => {
    const dir = scratch();
    const areas = [{ id: "H", name: "DFT" }];
    const items = ["aa", "bb"].map((slug) => ({ ...ITEM, slug, area: "H" }));
    const agents = happy({ deliver: () => ({ status: "ok", summary: "", merged: ["aa"], failed: [] }), "review-bb": () => ({ ...REVIEWED, status: "red", summary: "lint" }), "lead-": ruling(({ id, kind }) => (kind === "stuck" && id.startsWith("bb") ? null : undefined)) }, items);
    const first = Journal.open("one", { dir });
    await runSpur({ ...ARGS, areas }, agents, { journal: first });
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const { facts } = await runSpur({ ...ARGS, areas }, agents, { journal: second });
    second.close();
    expect(facts).toMatchObject({ round: 1, items: { aa: { state: "merged", area: "H", round: 1 }, bb: { state: "again", area: "H", attempt: 2, note: expect.stringMatching(/^review: lint/) } } });
    expect(facts.items.aa!.mergedAt).toBeUndefined();
    expect(facts.retries).toHaveLength(1);
  });

  it("counts no call the host did not take", () => {
    const journal = Journal.open("x");
    for (let i = 0; i < 3; i += 1) for (const e of ["begin", "refused"] as const) journal.write({ e, key: "k" });
    journal.write({ e: "begin", key: "k" });
    expect(journal.past().calls).toBe(1);
  });
});

describe("spur schemas", () => {
  it("are all accepted by a strict structured-output service, with and without areas", () => {
    const loose: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (typeof node !== "object" || node === null) return;
      if (Array.isArray(node)) return node.forEach((entry, i) => walk(entry, `${path}[${i}]`));
      const schema = node as Record<string, unknown>;
      if (typeof schema.properties === "object" && schema.properties !== null) {
        const names = Object.keys(schema.properties);
        const required = Array.isArray(schema.required) ? schema.required.map(String) : [];
        if (schema.additionalProperties !== false || names.length !== required.length || names.some((name) => !required.includes(name))) loose.push(path);
        for (const [name, sub] of Object.entries(schema.properties)) {
          if (!["type", "anyOf", "$ref", "enum", "const"].some((key) => key in (sub as object))) loose.push(`${path}.${name}: no type`);
          walk(sub, `${path}.${name}`);
        }
      } else if ([schema.type].flat().includes("object")) loose.push(`${path}: open object`);
      if ([schema.type].flat().includes("array") && schema.items === undefined) loose.push(`${path}: array without items`);
      walk(schema.items, `${path}[]`);
      walk(schema.anyOf, path);
    };
    for (const areas of [[], [{ id: "H", name: "DFT" }]]) {
      for (const [name, schema] of Object.entries(schemas(areas, true))) walk(strictSchema(schema), name);
    }
    expect(loose).toEqual([]);
  });
});
