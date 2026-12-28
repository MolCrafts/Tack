/**
 * What makes a run go at full strength and survive: every place stays taken
 * while there is work, a run cut off anywhere is carried on without doing a
 * finished step or a merge twice, a service that is down costs no item an
 * attempt, and the repository itself says what landed.
 */
import type { Message } from "../../packages/autodev/src/loop/types.ts";
import { afterEach, describe, expect, it } from "@rstest/core";
import { schemas } from "../../packages/autodev/src/loop/schemas.ts";
import { strictSchema } from "../../packages/codex/src/strict-schema.ts";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CUT_OFF } from "../../packages/autodev/src/loop/calls.ts";
import { type Repository, repository } from "../../packages/autodev/src/loop/git.ts";
import { hasJournal, Journal, journalPath } from "../../packages/autodev/src/loop/journal.ts";
import { Places, rankOf } from "../../packages/autodev/src/loop/places.ts";
import { happy, ITEM, NO_GIT, type Reply, runAutodev } from "../autodev-loop.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "autodev-resume-"));
  dirs.push(dir);
  return dir;
};

/** A repository and its agents: branches appear with Implement and land with Deliver, whoever hears about it. */
function world(slugs: string[]) {
  const merged = new Set<string>();
  const merges: string[] = [];
  const own = (label: string) => slugs.find((slug) => label.split("-").includes(slug));
  const git: Repository = { contains: async (_target, branch) => merged.has(branch), changed: async () => [], head: async () => undefined };
  const base = happy({
    census: () => {
      const open = slugs.filter((slug) => !merged.has(`autodev/${slug}`));
      return { gaps_remaining: open.length, items: open.map((slug) => ({ ...ITEM, slug })), summary: "" };
    },
    deliver: (prompt) => {
      const mine = slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`));
      for (const slug of mine.filter((one) => !merged.has(`autodev/${one}`))) {
        merges.push(slug);
        merged.add(`autodev/${slug}`);
      }
      return { status: "ok", summary: "", merged: mine, failed: [] };
    },
  });
  const reply: Reply = (prompt, label) => {
    const answer = base(prompt, label);
    // One of them has something to repair, so that the rounds of a check are cut and carried on too.
    if (label === "review-b") return { summary: "", problems: [{ title: "odd electrons", kind: "bug", where: "f:1", evidence: "$ run\nnan", expected: "E", pre_existing: false }], suggestions: [] };
    return label.startsWith("impl-") ? { ...(answer as object), branch: `autodev/${own(label)}`, worktree_path: `/w/${own(label)}` } : answer;
  };
  return { git, merges, reply };
}

describe("carrying a run on", () => {
  const ARGS = { optimize_rounds: 1, max_waves: 2, agents: 3 };
  const slugs = ["a", "b", "c"];

  it("loses nothing and repeats nothing, wherever the run was cut off", async () => {
    const whole = world(slugs);
    const total = (await runAutodev(ARGS, whole.reply, { repository: whole.git })).calls.length;
    expect(total).toBeGreaterThan(20);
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
        const end = await runAutodev(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal }).then(() => "ended", (error: unknown) => error);
        first.close();
        // How the calls interleave moves the count by one or two: this run was over before.
        if (!abort.signal.aborted) continue;
        expect(end).toBe("restart");

        const second = Journal.open("two", { dir, from: "one", args: ARGS });
        const rest = await runAutodev(ARGS, w.reply, { journal: second, repository: w.git });
        second.close();
        const where = `cut at call ${at} of ${total}${lost ? ", answer lost" : ""}`;
        expect([where, [...rest.value.landed].sort(), rest.value.blocked, rest.value.unfinished]).toEqual([where, slugs, [], []]);
        expect([where, [...w.merges].sort()]).toEqual([where, slugs]);
        const steps = (label: string) => !/^(census|deliver|retro|cleanup|ledger)-/.test(label);
        expect([where, rest.labels.filter((label) => steps(label) && answered.has(label))]).toEqual([where, []]);
      }
    }
  });

  it("ends after the steps under way: every answer is kept, and the run that carries on takes over no half-done step", async () => {
    const whole = world(slugs);
    const total = (await runAutodev(ARGS, whole.reply, { repository: whole.git })).calls.length;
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
      const end = await runAutodev(ARGS, slow, { journal: first, repository: w.git, signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason) }).then(() => "ended", (error: unknown) => error);
      first.close();
      if (!ending.signal.aborted) continue;
      expect([at, end, answered]).toEqual([at, "ended after its steps", begun]);

      const second = Journal.open("two", { dir, from: "one", args: ARGS });
      const rest = await runAutodev(ARGS, w.reply, { journal: second, repository: w.git });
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
    await expect(runAutodev(ARGS, long, { journal: first, repository: w.git, signal: abort.signal, ending: ending.signal, cancel: (reason) => abort.abort(reason), impatient: true })).rejects.toBe("ended after its steps");
    first.close();

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runAutodev(ARGS, w.reply, { journal: second, repository: w.git });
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
    await expect(runAutodev(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    appendFileSync(journalPath(dir, "one"), '{"e":"answer","key":"a/0/impl-a","val');

    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runAutodev(ARGS, w.reply, { journal: second, repository: w.git });
    second.close();
    expect(rest.logs[0]).toMatch(/^target this repository, /);
    expect(rest.logs.find((line) => line.startsWith("carrying on"))).toBe("carrying on: 0 merged before, 1 items go on where they were: a");
    expect(rest.calls[0]!.label).toBe("impl-a");
    expect(rest.calls[0]!.prompt.startsWith(CUT_OFF)).toBe(true);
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
    await expect(runAutodev(ARGS, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    let silent = 1;
    const rest = await runAutodev(ARGS, (prompt, label) => (label === "impl-a" && silent-- > 0 ? null : w.reply(prompt, label)), { journal: second, repository: w.git });
    second.close();
    // It gave no answer: the next one is a new agent, told what it takes over.
    expect(rest.calls.filter(({ label }) => label === "impl-a").map(({ opts }) => opts.resume)).toEqual([worker, undefined]);
    expect(rest.calls.filter(({ opts }) => opts.resume !== undefined)).toHaveLength(1);
    expect(rest.value.landed).toEqual(["a"]);
  });

  it("checks again what changed: an answer given before the step ahead of it was done anew judged other code", async () => {
    const dir = scratch();
    const w = world(["a"]);
    const abort = new AbortController();
    const first = Journal.open("one", { dir });
    // Everything but its merge is done when the run is stopped; carried on, it gets an Optimize round it did not have.
    const cut: Reply = (prompt, label) => {
      if (label.startsWith("deliver-")) abort.abort("restart");
      abort.signal.throwIfAborted();
      return w.reply(prompt, label);
    };
    await expect(runAutodev({ ...ARGS, optimize_rounds: 0 }, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await runAutodev({ ...ARGS, target_branch: "next", backends: ["cpu", "cuda"] }, w.reply, { journal: second, repository: w.git });
    second.close();
    expect(rest.logs[0]).toContain("merge into next");
    // Other backends were asked for: whether they work here is looked at again.
    expect(rest.labels[0]).toBe("bootstrap");
    expect(rest.labels.filter((label) => label.endsWith("-a") || label.includes("-a-"))).toEqual(["optimize-a-1", "verify-a"]);
    expect(rest.value.landed).toEqual(["a"]);
  });

  it("keeps an item set aside across a restart until what it waits for is merged, and a question to a person until it is answered", async () => {
    const dir = scratch();
    const w = world(["gw", "asks", "solver"]);
    const args = { ...ARGS, max_waves: 9, agents: 4 };
    let census = 0;
    let after = false;
    const waiting: Reply = (prompt, label) => {
      if (label.startsWith("census-")) return { gaps_remaining: 1, summary: "", items: ((census += 1) === 1 ? ["gw", "asks"] : census === 2 ? ["solver"] : []).map((slug) => ({ ...ITEM, slug })) };
      const at = { branch: `autodev/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      if (label === "impl-asks" && !after) return { status: "blocked", summary: "name undecided", waits_for: ["owner"], ...at };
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
    await expect(runAutodev(args, cut, { journal: first, repository: w.git, signal: abort.signal })).rejects.toBe("restart");
    first.close();
    after = true;
    const second = Journal.open("two", { dir, from: "one" });
    expect(second.past().open.map(({ item, on }) => [item.slug, on]).sort()).toEqual([["asks", ["owner"]], ["gw", ["solver"]], ["solver", undefined]]);
    let tell!: (message: Message) => string;
    const asked: string[] = [];
    const answering: Reply = (prompt, label) => {
      if (label === "impl-solver") {
        expect(() => tell({ kind: "answer", slug: "gw", text: "x" })).toThrow("those that do: asks");
        tell({ kind: "answer", slug: "asks", text: "call it mp2" });
      }
      if (label === "impl-asks") asked.push(prompt);
      return waiting(prompt, label);
    };
    const rest = await runAutodev(args, answering, { journal: second, repository: w.git, receive: (listener) => (tell = listener) });
    expect(second.past().open).toEqual([]);
    second.close();
    // It goes on in the same run, and its agent reads the answer.
    expect(asked[0]).toContain("DECIDED by the person this run works for: call it mp2");
    expect(rest.logs).toContain("gw: goes on, solver merged");
    // Its research is not done again, the step that was set aside is; and waiting was no attempt.
    expect(rest.labels.filter((label) => label === "research-gw")).toEqual([]);
    expect(rest.calls.filter((call) => call.label === "impl-gw").map((call) => /attempt \d/.exec(call.prompt)![0])).toEqual(["attempt 1"]);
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
    writeFileSync(journalPath(dir, "old"), '{"e":"run","v":0,"run":"old"}\n');
    expect(() => Journal.open("two", { dir, from: "old" })).toThrow(/not of version 1/);

    const w = world(["a"]);
    const slow: Reply = (prompt, label) => {
      const answer = w.reply(prompt, label) as { backends?: object[] };
      return label.startsWith("verify-") ? { ...answer, backends: answer.backends!.map((b) => ({ ...b, t_s: 80 })) } : answer;
    };
    const first = Journal.open("one", { dir });
    const abort = new AbortController();
    const args = { ...ARGS, optimize_rounds: 0, max_optimize_rounds: 0, max_waves: 9 };
    await expect(
      runAutodev(args, (prompt, label) => {
        if (label === "impl-a" && prompt.includes("attempt 3")) abort.abort("restart");
        abort.signal.throwIfAborted();
        return slow(prompt, label);
      }, { journal: first, repository: w.git, signal: abort.signal }),
    ).rejects.toBe("restart");
    first.close();
    const second = Journal.open("next", { dir, from: "one" });
    const rest = await runAutodev(args, slow, { journal: second, repository: w.git });
    second.close();
    // Two attempts before the restart, two after it.
    expect(rest.calls.filter((call) => call.label === "impl-a").map((call) => /attempt \d/.exec(call.prompt)![0])).toEqual(["attempt 3", "attempt 4"]);
    expect(rest.value.blocked[0]!.why).toContain("gave up after 4 attempts");
  });
});

describe("places", () => {
  it("gives a free place to what matters most, in the order asked among equals", async () => {
    const places = new Places(1);
    const order: string[] = [];
    await places.take(rankOf("Research"));
    const asked = ["Research", "Implement", "Deliver", "Implement 2", "Census"].map((phase) => places.take(rankOf(phase.replace(" 2", ""))).then(() => void order.push(phase)));
    for (let i = 0; i < asked.length; i += 1) {
      places.give();
      await new Promise((next) => setTimeout(next, 0));
    }
    await Promise.all(asked);
    expect(order).toEqual(["Deliver", "Census", "Implement", "Implement 2", "Research"]);
    places.give();
    expect(places.free).toBe(1);
  });

  it("keeps every agent of the run at work while there is something to do", async () => {
    // A clock of our own: each agent takes as long as its step usually does, and the next to end is let go.
    const minutes: Record<string, number> = { research: 9, impl: 35, port: 20, verify: 18, review: 6, simplify: 10, confirm: 8, census: 14, deliver: 7, retro: 4, ledger: 3, cleanup: 3 };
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
        return { gaps_remaining: items - n, summary: "", items: Array.from({ length: wanted }, () => ({ ...ITEM, slug: `i${n++}` })) };
      },
      deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"(i\d+)"/g)].map((m) => m[1]!), failed: [] }),
    });
    const reply: Reply = async (prompt, label) => {
      live += 1;
      await new Promise<void>((go) => due.push({ at: now + (minutes[label.split("-")[0]!] ?? 5) * (0.6 + ((due.length * 7919 + label.length * 31) % 80) / 100), go }));
      live -= 1;
      const answer = await base(prompt, label);
      if (label.startsWith("impl-")) return { ...(answer as object), branch: `autodev/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      return answer;
    };
    let over = false;
    const run = runAutodev({ optimize_rounds: 0, max_waves: 100, agents }, reply).finally(() => (over = true));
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
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 2, max_item_attempts: 1 }, (prompt, label) => {
      if (label === "verify-a" && dead < 5) return ((dead += 1), null);
      return w.reply(prompt, label);
    }, { repository: w.git });
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.labels.filter((label) => label === "impl-a")).toHaveLength(1);
    expect(run.labels.filter((label) => label === "verify-a")).toHaveLength(6);
    expect(run.logs).toContain("a: no answer at verify; it goes on there");
    expect(run.logs.some((line) => line.includes("(attempt"))).toBe(false);
  });

  it("leaves one item to a person when only its step never answers", async () => {
    const others = ["b", "c", "d", "e", "f", "g"];
    const w = world(["a", ...others]);
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 4, research_ahead: 3 }, async (prompt, label) => {
      if (label === "simplify-a") return null;
      await new Promise((next) => setTimeout(next, 2));
      return w.reply(prompt, label);
    }, { repository: w.git });
    expect([...run.value.landed].sort()).toEqual(others);
    expect(run.value.blocked).toMatchObject([{ slug: "a", why: "no agent answered at simplify, 4 times", branch: "autodev/a" }]);
  });

  it("stops with everything kept when nobody answers any more, and pauses longer and longer before that", async () => {
    const w = world(files);
    const journal = Journal.open("one");
    let down = false;
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 2 }, (prompt, label) => {
      if (label.startsWith("verify-")) down = true;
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
    const died1 = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 2 }, (prompt, label) => {
      const answer = w.reply(prompt, label);
      if (label.startsWith("deliver-") && !died) return ((died = true), null);
      return answer;
    }, { repository: w.git });
    expect([...died1.value.landed].sort()).toEqual(["a", "b"]);
    expect(w.merges.sort()).toEqual(["a", "b"]);

    // It reports a merge that never happened: the branch is merged again, then goes back to its author.
    const never = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 1, max_item_attempts: 1 }, world(["a"]).reply, { repository: { ...NO_GIT, contains: async () => false } });
    expect(never.labels.filter((label) => label.startsWith("deliver-"))).toHaveLength(3);
    expect(never.logs).toContain("deliver-w1 calls a merged, but dev does not hold autodev/a: it is merged again");
    expect(never.value).toMatchObject({ landed: [], blocked: [{ slug: "a" }] });
  });

  it("keeps an item's files taken by what its branch really changed", async () => {
    const w = world(["a", "b"]);
    const reply: Reply = (prompt, label) => {
      const answer = w.reply(prompt, label) as object;
      if (label === "research-a") return { ...answer, touches: ["src/a.cpp"] };
      if (label === "research-b") return { ...answer, touches: ["src/core.cpp"], rewrites: ["src/core.cpp"] };
      return answer;
    };
    // a never planned to touch core.cpp, but did.
    const git: Repository = { ...w.git, changed: async (_target, branch) => (branch === "autodev/a" ? ["src/core.cpp"] : []) };
    const slow: Reply = async (prompt, label) => {
      if (label === "research-b") await new Promise((next) => setTimeout(next, 5));
      if (label === "port-a-cuda") await new Promise((next) => setTimeout(next, 30));
      return reply(prompt, label);
    };
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 3 }, slow, { repository: git });
    expect(run.logs).toContain("waiting b: a is changing src/core.cpp");
    expect(run.logs.indexOf("merged a (round 1)")).toBeLessThan(run.logs.findIndex((line) => line.startsWith("writing b")));
  });

  it("reads a real repository", async () => {
    const dir = scratch();
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "dev");
    git("commit", "-q", "--allow-empty", "-m", "one");
    git("switch", "-q", "-c", "autodev/a");
    writeFileSync(join(dir, "é a.txt"), "x");
    git("add", ".");
    git("commit", "-q", "-m", "two");
    const repo = repository(dir);
    expect(await repo.contains("dev", "autodev/a")).toBe(false);
    expect(await repo.changed("dev", "autodev/a")).toEqual(["é a.txt"]);
    git("switch", "-q", "dev");
    git("merge", "-q", "--no-ff", "-m", "m", "autodev/a");
    expect(await repo.contains("dev", "autodev/a")).toBe(true);
    expect(await repo.contains("the current branch", "autodev/a")).toBeUndefined();
    expect(await repo.contains("dev", "autodev/none")).toBeUndefined();
    expect(await repo.changed("--output=/tmp/x", "autodev/a")).toBeUndefined();
    expect(await repository(join(dir, "nope")).contains("dev", "autodev/a")).toBeUndefined();
  });
});

describe("carrying a run on after its last census", () => {
  const ARGS = { optimize_rounds: 0, max_waves: 1, agents: 3 };

  it("gives an item that waited for a person its attempt when the answer is there", async () => {
    const dir = scratch();
    const undecided = happy({ impl: () => ({ status: "blocked", summary: "name undecided", waits_for: ["owner"], worktree_path: "/w", branch: "autodev/df-mp2" }) });
    const first = Journal.open("one", { dir });
    expect((await runAutodev(ARGS, undecided, { journal: first })).value).toMatchObject({ landed: [], unfinished: [{ slug: "df-mp2" }] });
    first.write({ e: "decided", slug: "df-mp2", text: "mp2" });
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    expect((await runAutodev(ARGS, happy(), { journal: second })).value).toMatchObject({ landed: ["df-mp2"], unfinished: [] });
    second.close();
  });

  it("asks the set-up again when it failed, or when it was given for other arguments", async () => {
    const dir = scratch();
    let n = 0;
    const part = async (args: object, reply: Reply) => {
      const journal = Journal.open(`s${n + 1}`, { dir, ...(n > 0 && { from: `s${n}` }) });
      n += 1;
      const { labels } = await runAutodev({ ...ARGS, ...args }, reply, { journal });
      journal.close();
      return labels.filter((label) => label === "bootstrap" || label === "verifier");
    };
    const down = { status: "blocked", summary: "the cluster is down", branch: "dev", backends: [] };
    expect(await part({}, happy({ bootstrap: () => down }))).toEqual(["bootstrap"]);
    // The same arguments: it was the cluster that failed.
    expect(await part({}, happy({ verifier: () => ({ status: "draft", summary: "it did not start", skill_dir: "s" }) }))).toEqual(["bootstrap", "verifier"]);
    expect(await part({}, happy())).toEqual(["verifier"]);
    expect(await part({}, happy())).toEqual([]);
    expect(await part({ goal: "another", agents: 5 }, happy())).toEqual([]);
    expect(await part({ compute: { cluster: "other" } }, happy())).toEqual(["bootstrap"]);
    expect(await part({ compute: { cluster: "other" }, verification: { skill: "skills/mine" } }, happy())).toEqual(["verifier"]);
  });

  it("gives it one attempt, not a new series of them", async () => {
    const dir = scratch();
    const red = happy({ simplify: () => ({ status: "red", summary: "lint" }) });
    const first = Journal.open("one", { dir });
    expect((await runAutodev(ARGS, red, { journal: first })).value.unfinished).toMatchObject([{ attempt: 1 }]);
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const run = await runAutodev(ARGS, red, { journal: second });
    second.close();
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(1);
    expect(run.value.unfinished).toMatchObject([{ attempt: 2 }]);
  });

  it("writes to the ledger what a dead ledger step left out", async () => {
    const dir = scratch();
    const first = Journal.open("one", { dir });
    expect((await runAutodev(ARGS, happy({ ledger: () => null }), { journal: first })).value).toMatchObject({ status: "no_answers", landed: ["df-mp2"] });
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const run = await runAutodev(ARGS, happy(), { journal: second });
    second.close();
    expect(run.calls.find(({ label }) => label.startsWith("ledger-"))?.prompt).toContain("df-mp2");
    expect(run.value).toMatchObject({ landed: ["df-mp2"] });
  });

  it("reports what the earlier part did with every item, without counting it as merged now", async () => {
    const dir = scratch();
    const areas = [{ id: "H", name: "DFT" }];
    const items = ["aa", "bb"].map((slug) => ({ ...ITEM, slug, area: "H" }));
    const agents = happy({ deliver: () => ({ status: "ok", summary: "", merged: ["aa"], failed: [] }), "simplify-bb": () => ({ status: "red", summary: "lint" }) }, items);
    const first = Journal.open("one", { dir });
    await runAutodev({ ...ARGS, areas }, agents, { journal: first });
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const { facts } = await runAutodev({ ...ARGS, areas }, agents, { journal: second });
    second.close();
    expect(facts).toMatchObject({ round: 1, items: { aa: { state: "merged", area: "H", round: 1 }, bb: { state: "parked", asks: true, area: "H", attempt: 2, note: expect.stringMatching(/^simplify: lint\. That stopped it twice in a row/) } } });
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

describe("autodev schemas", () => {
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
      for (const [name, schema] of Object.entries(schemas(areas))) walk(strictSchema(schema), name);
    }
    expect(loose).toEqual([]);
  });
});
