/**
 * Merging by program and testing afterwards (packages/autodev/src/loop/trunk.ts),
 * on a real repository with stubbed agents that commit: clean merges, conflicts,
 * a set that fails together, and a merge the complete suites find out later.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Calls } from "../../packages/autodev/src/loop/calls.ts";
import { repository } from "../../packages/autodev/src/loop/git.ts";
import { Journal } from "../../packages/autodev/src/loop/journal.ts";
import { Places } from "../../packages/autodev/src/loop/places.ts";
import { firstSize, nextSize } from "../../packages/autodev/src/loop/throttle.ts";
import { trunk } from "../../packages/autodev/src/loop/trunk.ts";
import type { Message } from "../../packages/autodev/src/loop/types.ts";
import { happy, ITEM, type Reply, runAutodev } from "../autodev-loop.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The quick check fails where left and right are together; the complete suite where the file `bad` is. */
const MERGE = { check: "! { test -f left && test -f right; } || { echo left and right clash; exit 1; }", suites: ["test ! -f bad || { echo 'test_total FAILED'; exit 1; }", "true"] };

function world(files: Record<string, Record<string, string>>, answers: Record<string, (tree: string, prompt: string) => unknown> = {}, merge = MERGE) {
  const dir = mkdtempSync(join(tmpdir(), "autodev-trunk-"));
  dirs.push(dir);
  const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git(dir, "init", "-q", "-b", "dev");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@t");
  writeFileSync(join(dir, ".gitignore"), ".tack\n");
  writeFileSync(join(dir, "list"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "start");
  const treeOf = (slug: string) => join(dir, ".tack", "wt", slug);
  const commit = (slug: string, changed: Record<string, string>, message = slug) => {
    for (const [name, text] of Object.entries(changed)) writeFileSync(join(treeOf(slug), name), text);
    git(treeOf(slug), "add", "-A");
    git(treeOf(slug), "commit", "-qm", message);
  };
  const base = happy({}, Object.keys(files).map((slug) => ({ ...ITEM, slug })));
  const reply: Reply = async (prompt, label) => {
    const slug = Object.keys(files).find((one) => label.split("-").includes(one));
    const own = Object.keys(answers).find((prefix) => label.startsWith(prefix));
    if (own !== undefined) return answers[own]!(slug === undefined ? dir : treeOf(slug), prompt);
    if (label.startsWith("impl-") && slug !== undefined) {
      if (!existsSync(treeOf(slug))) {
        mkdirSync(join(dir, ".tack", "wt"), { recursive: true });
        git(dir, "worktree", "add", "-q", "-b", `autodev/${slug}`, treeOf(slug), /from (\S+)\. /.exec(prompt)?.[1] ?? "dev");
        commit(slug, files[slug]!);
      }
      return { status: "green", summary: "", worktree_path: treeOf(slug), branch: `autodev/${slug}` };
    }
    if (label.startsWith("research-")) return { status: "ok", algorithm: "a", oracle_files: "f", plan: "p", touches: Object.keys(files[slug!]!) };
    return base(prompt, label);
  };
  const signal = new AbortController().signal;
  const its = trunk(dir, merge, { target: "dev", prefix: "autodev/" }, signal);
  const run = (args: object = {}, more: Parameters<typeof runAutodev>[2] = {}) => runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 4, backends: ["cpu"], merge, target_branch: "dev", ...args }, reply, { repository: repository(dir), trunk: its, ...more });
  const inDev = () => git(dir, "ls-tree", "--name-only", "dev").split("\n");
  return { dir, git: (...args: string[]) => git(dir, ...args), at: git, commit, treeOf, run, inDev, trunk: its };
}

describe("merging first and testing afterwards", () => {
  it("merges finished branches without an agent, proves the result with the suites, and marks it", async () => {
    const w = world({ a: { a: "1" }, b: { b: "1" } });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.labels.filter((label) => /^(deliver|merge|culprits)-/.test(label))).toEqual([]);
    expect(w.inDev()).toEqual(expect.arrayContaining(["a", "b"]));
    expect(w.git("rev-parse", "autodev/green")).toBe(w.git("rev-parse", "dev"));
    expect(run.facts.suite).toMatchObject({ ok: true, commit: w.git("rev-parse", "dev") });
    // The checkout that has the target branch follows it.
    expect(existsSync(join(w.dir, "a"))).toBe(true);
  });

  it("has an agent settle a conflict in the item's own worktree, and checks again what that agent says", async () => {
    const settled = (rerun: string) => (tree: string) => {
      const w = one;
      try {
        w.at(tree, "merge", "dev");
      } catch {
        w.commit(tree.at(-1)!, { list: "one\ntwo\nthree\n" }, "merge dev");
      }
      return { status: "green", summary: "", rerun, why: "only the list was in conflict" };
    };
    let one = world({ a: { list: "one\ntwo\n" }, b: { list: "one\nthree\n" } }, { "merge-": settled("nothing") });
    const run = await one.run({ merge_batch: 2 });
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    const second = run.labels.find((l) => l.startsWith("merge-"))!.split("-")[1]!;
    expect(run.calls.filter((c) => c.label.startsWith("merge-")).map((c) => c.prompt.includes("git merge conflicts in list."))).toEqual([true]);
    expect(run.logs).toContain(`${second}: merge settled, to check again: nothing (only the list was in conflict)`);
    expect(run.labels.filter((l) => l.startsWith("verify-")).sort()).toEqual(["verify-a", "verify-b"]);

    one = world({ a: { list: "one\ntwo\n" }, b: { list: "one\nthree\n" } }, { "merge-": settled("all") });
    const whole = await one.run({ merge_batch: 2 });
    expect(whole.labels.filter((l) => /^verify-.-m1$/.test(l))).toHaveLength(1);
    expect(whole.value.landed).toHaveLength(2);
  });

  it("finds in halves which of a set fails the quick check, and merges the rest", async () => {
    const w = world({ a: { left: "1" }, b: { right: "1" }, c: { c: "1" } }, { "merge-": (tree) => {
      // Whichever of the two came second.
      const [slug, name] = tree.endsWith("a") ? ["a", "left"] : ["b", "right"];
      w.at(tree, "merge", "-q", "--no-edit", "dev");
      w.at(tree, "mv", name!, `${name}2`);
      w.commit(slug!, {}, "rename");
      return { status: "green", summary: "", rerun: "quick", why: "one file renamed" };
    } });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
    expect(run.calls.filter((c) => c.label.startsWith("merge-")).map((c) => c.prompt.includes("left and right clash"))).toEqual([true]);
    expect(w.inDev().filter((name) => name.endsWith("2"))).toHaveLength(1);
  });

  it("takes a merge out again when the suites fail on it, and has its author bring the changes back", async () => {
    let fixed = false;
    const w = world(
      { a: { a: "1" }, b: { b: "1", bad: "1" } },
      {
        "culprits-": (_dir, prompt) => {
          expect(prompt).toContain("test_total FAILED");
          // It leaves the suites' worktree off its branch, in the middle of a revert.
          const suite = join(w.dir, ".tack", "tmp", "suite");
          w.at(suite, "checkout", "-q", "--detach");
          w.at(suite, "revert", "--no-commit", "-m", "1", w.git("log", "--merges", "--format=%H", "--grep=autodev/b", "dev").split("\n")[0]!);
          return { cause: "branches", summary: "b breaks test_total", culprits: [{ slug: "b", why: "test_total: remove bad" }] };
        },
        "impl-b": (tree, prompt) => {
          if (!prompt.includes("CONTINUE")) {
            w.git("worktree", "add", "-q", "-b", "autodev/b", tree, "dev");
            w.commit("b", { b: "1", bad: "1" });
          } else {
            const revert = /git revert (\w+) there/.exec(prompt)![1]!;
            w.at(tree, "merge", "-q", "--no-edit", "dev");
            expect(existsSync(join(tree, "b"))).toBe(false);
            w.at(tree, "revert", "--no-edit", revert);
            w.at(tree, "rm", "-q", "bad");
            w.commit("b", {}, "repair");
            fixed = true;
          }
          return { status: "green", summary: "", worktree_path: tree, branch: "autodev/b" };
        },
      },
    );
    const dir = mkdtempSync(join(tmpdir(), "autodev-trunk-journal-"));
    dirs.push(dir);
    const journal = Journal.open("one", { dir });
    const run = await w.run({ max_waves: 2 }, { journal });
    expect(fixed).toBe(true);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.facts.items.b).toMatchObject({ state: "merged", attempt: 2 });
    expect(w.inDev()).toEqual(expect.arrayContaining(["a", "b"]));
    expect(w.inDev()).not.toContain("bad");
    expect(w.git("rev-parse", "autodev/green")).toBe(w.git("rev-parse", "dev"));
    expect(journal.past()).toMatchObject({ open: [] });
    journal.close();
  });

  /** Every file bad-* is a failure with a name. */
  const NAMED = { check: "true", suites: ["r=0; for f in bad-*; do [ ! -f $f ] || { echo \"failing: $f\"; r=1; }; done; exit $r", "true"] };

  it("remembers what a merge broke that cannot be taken out: only other failures are looked into, and red stays red", async () => {
    const suites: (string[] | undefined)[] = [];
    const asked: string[] = [];
    const found = Promise.withResolvers<undefined>();
    const until = async (true_: () => boolean) => {
      while (!true_()) await new Promise((next) => setTimeout(next, 10));
    };
    let green: string | undefined = "";
    const begin = (slug: string, tree: string, files: Record<string, string>) => {
      w.git("worktree", "add", "-q", "-b", `autodev/${slug}`, tree, "dev");
      w.commit(slug, files);
    };
    const repair = (slug: string, tree: string, prompt: string) => {
      w.at(tree, "merge", "-q", "--no-edit", "dev");
      const revert = /git revert (\w+) there/.exec(prompt)?.[1];
      if (revert !== undefined) w.at(tree, "revert", "--no-edit", revert);
      w.at(tree, "rm", "-q", `bad-${slug}`);
      w.commit(slug, {}, "repair");
    };
    const journal = Journal.open("known");
    const w = world(
      { b: { list: "b", "bad-b": "1" }, d: { "bad-d": "1" } },
      {
        "culprits-": (_dir, prompt) => {
          asked.push(prompt);
          if (asked.length > 1) return { cause: "branches", summary: "d", culprits: [{ slug: "d", tests: ["bad-d"], why: "bad-d" }] };
          // Something was built on b meanwhile, so it cannot be reverted.
          writeFileSync(join(w.dir, "list"), "b and more");
          w.git("commit", "-qam", "built on b");
          found.resolve(undefined);
          return { cause: "branches", summary: "b", culprits: [{ slug: "b", tests: ["bad-b"], why: "bad-b" }] };
        },
        "impl-b": (tree, prompt) => {
          if (!prompt.includes("CONTINUE")) begin("b", tree, { list: "b", "bad-b": "1" });
          else expect(prompt).toContain("has not been reviewed: bad-b is gone");
          return { status: "green", summary: "", worktree_path: tree, branch: "autodev/b" };
        },
        "mend-b": async (tree, prompt) => {
          expect(prompt).toContain('Failing: ["bad-b"]');
          expect(journal.past().broken).toEqual({ b: { tests: ["bad-b"], why: "bad-b" } });
          await until(() => suites.some((failing, i) => i > suites.findIndex((one) => one?.includes("bad-d")) && failing?.join() === "bad-b" && asked.length === 2));
          green = await w.trunk.green();
          repair("b", tree, prompt);
          return { status: "green", summary: "bad-b is gone", rerun: "all", why: "it computes" };
        },
        "impl-d": async (tree, prompt) => {
          if (!prompt.includes("CONTINUE")) {
            await found.promise;
            begin("d", tree, { "bad-d": "1", d: "1" });
          } else repair("d", tree, prompt);
          return { status: "green", summary: "", worktree_path: tree, branch: "autodev/d" };
        },
      },
      NAMED,
    );
    const test = async (commit: string) => {
      const ran = await w.trunk.test(commit);
      suites.push(ran.failing);
      return ran;
    };
    const run = await w.run({ max_waves: 2 }, { journal, trunk: { ...w.trunk, test } });
    expect(run.logs.some((line) => line.includes("b: broke dev and cannot be taken out"))).toBe(true);
    expect(asked).toHaveLength(2);
    expect(asked[0]).not.toContain("KNOWN already");
    expect(asked[1]).toContain('{"b":["bad-b"]}');
    expect(run.logs.some((line) => line.startsWith("dev fails only what is known, broken by b"))).toBe(true);
    // The known failure alone did not make dev green.
    expect(w.git("ls-tree", "--name-only", green ?? "dev~99")).not.toContain("bad-b");
    expect([...run.value.landed].sort()).toEqual(["b", "d"]);
    // Merged as soon as it was repaired; reviewed and verified after that.
    const at = (label: string) => run.labels.lastIndexOf(label);
    expect(run.labels.filter((label) => label.startsWith("mend-"))).toEqual(["mend-b"]);
    expect(at("verify-b")).toBeGreaterThan(at("mend-b"));
    expect(run.logs.filter((line) => line.startsWith("merged b "))).toHaveLength(3);
    expect(w.git("rev-parse", "autodev/green")).toBe(w.git("rev-parse", "dev"));
    expect(journal.past().broken).toEqual({});
  });

  it("still knows it when the run is carried on, and an agent looks when a suite gives no names", async () => {
    for (const [merge, looked] of [[NAMED, false], [{ check: "true", suites: ["test ! -f bad-b"] }, true]] as const) {
      const w = world({ a: { a: "1" } }, { "culprits-": () => ({ cause: "older", summary: "", culprits: [] }) }, { check: merge.check, suites: [...merge.suites] });
      writeFileSync(join(w.dir, "bad-b"), "1");
      w.git("add", "bad-b");
      w.git("commit", "-qm", "b");
      const journal = Journal.open("carried");
      journal.write({ e: "broken", slug: "b", tests: ["bad-b"], why: "" });
      const run = await w.run({}, { journal });
      expect(run.value.landed).toEqual(["a"]);
      expect(run.labels.some((l) => l.startsWith("culprits-"))).toBe(looked);
      expect(await w.trunk.green()).not.toBe(w.git("rev-parse", "dev"));
    }
  });

  it("goes on with the repair when it was cut off", async () => {
    const w: ReturnType<typeof world> = world({ b: {} }, {
      census: () => ({ gaps: 0, items: [] }),
      "mend-b": (tree) => {
        w.at(tree, "rm", "-q", "bad-b");
        w.commit("b", {}, "repair");
        return { status: "green", summary: "", rerun: "affected", why: "" };
      },
    }, NAMED);
    w.git("worktree", "add", "-q", "-b", "autodev/b", w.treeOf("b"), "dev");
    w.commit("b", { "bad-b": "1" });
    await w.trunk.test(w.git("rev-parse", "dev"));
    w.git("merge", "-q", "--no-ff", "--no-edit", "autodev/b");
    const journal = Journal.open("cut");
    journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug: "b" }, round: 1 });
    journal.write({ e: "settled", settled: { slug: "b", outcome: "merged", wave: 1, worktree: w.treeOf("b"), note: { slug: "b", kind: "capability", branch: "autodev/b", merge: w.git("rev-parse", "dev"), closes: [] } } });
    journal.write({ e: "broken", slug: "b", tests: ["bad-b"], why: "bad-b" });
    const run = await w.run({}, { journal });
    expect(run.labels.filter((label) => /^(mend|culprits)-/.test(label))).toEqual(["mend-b"]);
    expect(w.git("rev-parse", "autodev/green")).toBe(w.git("rev-parse", "dev"));
    expect(w.inDev()).not.toContain("bad-b");
    expect(run.value.landed).toEqual(["b"]);
  });

  it("asks no author when the machine failed, and gives up testing the same commit after a while", async () => {
    const w = world({ a: { bad: "1" } }, { "culprits-": () => ({ cause: "machine", summary: "the disk was full", culprits: [] }) });
    const run = await w.run();
    expect(run.value.landed).toEqual(["a"]);
    expect(run.labels.filter((l) => l.startsWith("culprits-"))).toHaveLength(3);
    // Nothing red is ever marked green.
    expect(await w.trunk.green()).toBe(w.git("rev-parse", "dev~1"));
  });

  it("runs the quick check before anybody reads the code, and has its author repair what it finds", async () => {
    const w = world({ a: { left: "1", right: "1" } }, { "repair-a": (tree) => (w.at(tree, "rm", "-q", "right"), w.commit("a", {}, "fix"), { status: "green", summary: "" }) });
    const run = await w.run();
    expect(run.labels.filter((l) => l.includes("-a"))).toEqual(["research-a", "impl-a", "repair-a-review-1", "review-a", "simplify-a", "verify-a"]);
    expect(run.value.landed).toEqual(["a"]);
  });

  it("does not run it again when carried on behind it: the worktree holds what the later step was doing", async () => {
    // The check would fail now: the step that was cut off had written half of something.
    const w = world({ a: { a: "1" } }, { "optimize-a": (tree) => (writeFileSync(join(tree, "left"), ""), writeFileSync(join(tree, "right"), ""), stop.abort("restart"), Promise.reject(new Error("cut off"))) });
    const stop = new AbortController();
    const dir = mkdtempSync(join(tmpdir(), "autodev-trunk-journal-"));
    dirs.push(dir);
    const first = Journal.open("one", { dir });
    await expect(w.run({ optimize_rounds: 1 }, { journal: first, signal: stop.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await w.run({ optimize_rounds: 0 }, { journal: second });
    second.close();
    expect(rest.labels.filter((l) => l.startsWith("repair-"))).toEqual([]);
    expect(rest.logs.filter((line) => line.includes("quick check"))).toEqual([]);
  });
});

describe("what keeps branches from meeting", () => {
  it("splits a file that branches conflict in again and again", async () => {
    const files = { a: { list: "one\n2\n" }, b: { list: "one\n3\n" }, c: { list: "one\n4\n" } };
    const w = world(files, { "merge-": (tree) => {
      try {
        w.at(tree, "merge", "dev");
      } catch {
        w.at(tree, "checkout", "--theirs", "list");
        w.at(tree, "commit", "-qam", "merge dev");
      }
      return { status: "green", summary: "", rerun: "quick", why: "both added" };
    } });
    const run = await w.run({ split_after: 2 });
    expect(run.logs).toContain("list was in conflict 2 times: it is split");
    expect(run.facts.items["split-list"]).toMatchObject({ backends: ["cpu"] });
  });

  it("does not count a file the target branch no longer has", async () => {
    const w = world({ a: { list: "one\n2\n" } });
    w.git("worktree", "add", "-q", "-b", "autodev/a", w.treeOf("a"), "dev");
    w.commit("a", { list: "one\n2\n" });
    w.git("rm", "-q", "list");
    w.git("commit", "-qm", "split the list");
    const { refused } = await w.trunk.gather(["autodev/a"]);
    expect(refused).toMatchObject([{ files: ["list"], standing: [] }]);
  });

  it("keeps others from the functions a plan names in a file it restructures, not from the whole file", async () => {
    const items = ["a", "b", "c"].map((slug) => ({ ...ITEM, slug }));
    const waits = async (changes: Record<string, string[]>) => {
      const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["a", "b", "c"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items);
      return (await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 4 }, (prompt, label) => (label.startsWith("research-") ? { ...(base(prompt, label) as object), touches: ["src/scf.py"], rewrites: label === "research-a" ? ["src/scf.py"] : [], changes: changes[label.at(-1)!] ?? [] } : base(prompt, label)))).logs.filter((line) => line.startsWith("waiting"));
    };
    expect(await waits({ a: ["src/scf.py#MP2"], b: ["src/scf.py#MP2"] })).toEqual(["waiting b: a is changing src/scf.py#MP2"]);
    expect(await waits({})).toEqual(["waiting b: a is changing src/scf.py", "waiting c: a is changing src/scf.py"]);
  });

  it("does items that change the same function one after the other, and the rest at once", async () => {
    const items = ["a", "b", "c"].map((slug) => ({ ...ITEM, slug }));
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["a", "b", "c"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items);
    const changes: Record<string, string[]> = { a: ["src/hf.py#run_scf", "bind.cpp#bind"], b: ["src/hf.py#run_scf"], c: ["src/hf.py#mix", "bind.cpp#bind"] };
    // Everybody registers in bind.cpp: that holds nobody up.
    const run = await runAutodev({ shared_files: ["bind.cpp"], optimize_rounds: 0, max_waves: 1, agents: 4 }, (prompt, label) => (label.startsWith("research-") ? { ...(base(prompt, label) as object), touches: ["src/hf.py"], changes: changes[label.at(-1)!] } : base(prompt, label)));
    expect(run.logs.filter((line) => line.startsWith("waiting"))).toEqual(["waiting b: a is changing src/hf.py#run_scf"]);
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
  });

  it("merges the CPU path of a capability first and goes on with the other backends from there", async () => {
    const order: string[] = [];
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["df-mp2", "df-mp2-cuda"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, cpu_first: true }, (prompt, label) => (order.push(label), base(prompt, label)));
    expect(run.value.landed).toEqual(["df-mp2", "df-mp2-cuda"]);
    expect(order).not.toContain("port-df-mp2-cuda");
    expect(order.indexOf("research-df-mp2-cuda")).toBeGreaterThan(order.indexOf("deliver-w1"));
    expect(order).toContain("port-df-mp2-cuda-cuda");
  });

  it("takes more work while it is going", async () => {
    let tell!: (message: Message) => string;
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["df-mp2", "extra"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, (prompt, label) => {
      if (label === "impl-df-mp2") expect(tell({ kind: "add", items: [{ ...ITEM, slug: "extra" } as never, ITEM as never] })).toBe("1 items added; the run has already: df-mp2");
      return base(prompt, label);
    }, { receive: (listener) => (tell = listener) });
    expect([...run.value.landed].sort()).toEqual(["df-mp2", "extra"]);
  });

  it("leaves the tooling of an earlier part of the run out when it takes none", async () => {
    const journal = Journal.open("tools");
    journal.write({ e: "queued", item: { ...ITEM, slug: "tool", kind: "tooling" }, round: 1 });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 2, tooling: false }, happy({ census: () => ({ gaps_remaining: 0, items: [], summary: "" }) }), { journal });
    expect(run.logs).toContain("tool: left out: this run takes no tooling");
    expect(run.labels.filter((label) => label.endsWith("-tool"))).toEqual([]);
  });

  it("finishes what was begun before it starts anything new", async () => {
    const journal = Journal.open("unfinished");
    for (const slug of ["new-1", "new-2", "old-1", "old-2"]) journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug }, round: 1 });
    for (const slug of ["old-1", "old-2"]) journal.write({ e: "answer", key: `${slug}/0/research-${slug}`, value: { status: "ok", algorithm: "DF", oracle_files: "", plan: "p" } });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 2 }, happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["new-1", "new-2", "old-1", "old-2"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }), census: () => ({ gaps_remaining: 0, items: [], summary: "" }) }), { journal });
    expect(run.labels.filter((label) => /^(research|impl)-/.test(label)).slice(0, 2).sort()).toEqual(["impl-old-1", "impl-old-2"]);
    const firstNew = run.labels.findIndex((label) => label.startsWith("research-new"));
    expect(firstNew).toBeGreaterThan(run.labels.findIndex((label) => label.startsWith("verify-old")));
    expect([...run.value.landed].sort()).toEqual(["new-1", "new-2", "old-1", "old-2"]);
  });

  it("hands the times taken on the way to Simplify, and still times the finished branch in Verify", async () => {
    const cpu = { backend: "cpu", built: true, ran: true, t_s: 4.25 };
    const impl = () => ({ status: "green", summary: "", worktree_path: "/w/df", branch: "autodev/df-mp2", head_sha: "aaa111", backends: [cpu], t_oracle_s: 8.5 });
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy({ impl }));
    const prompt = (label: string) => run.calls.find((call) => call.label === label)!.prompt;
    expect(prompt("simplify-df-mp2")).toContain('"head_sha":"aaa111","backends":[{"backend":"cpu","built":true,"ran":true,"t_s":4.25}],"t_oracle_s":8.5');
    expect(prompt("verify-df-mp2")).not.toContain("4.25");
    const untimed = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy());
    expect(untimed.calls.find((call) => call.label === "simplify-df-mp2")!.prompt).not.toContain("Timed already");
  });

  it("lets items change the same function at once when nothing else is left for the places", async () => {
    const journal = Journal.open("last");
    const slugs = ["a", "b"];
    for (const slug of slugs) {
      journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug }, round: 1 });
      journal.write({ e: "answer", key: `${slug}/0/research-${slug}`, value: { status: "ok", algorithm: "DF", oracle_files: "", plan: "p", touches: ["src/hf.py"], changes: ["src/hf.py#run_scf"] } });
    }
    const both = Promise.withResolvers<undefined>();
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });
    let begun = 0;
    const run = await runAutodev({ optimize_rounds: 0, agents: 4, new_items: false }, async (prompt, label) => {
      if (label.startsWith("impl-")) {
        if ((begun += 1) === 2) both.resolve(undefined);
        await both.promise;
      }
      return base(prompt, label);
    }, { journal });
    expect([...run.value.landed].sort()).toEqual(slugs);
  });

  it("with new_items off finishes what was begun, starts nothing else and ends", async () => {
    const journal = Journal.open("closing");
    for (const slug of ["old", "new"]) journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug }, round: 1 });
    journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug: "branch", continue_branch: "autodev/branch" }, round: 1 });
    journal.write({ e: "answer", key: "old/0/research-old", value: { status: "ok", algorithm: "DF", oracle_files: "", plan: "p" } });
    const run = await runAutodev({ optimize_rounds: 0, agents: 4, new_items: false, cpu_first: true }, happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["old", "branch"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }), { journal });
    expect([...run.value.landed].sort()).toEqual(["branch", "old"]);
    expect(run.logs).toContain("new: left for later: nobody has begun it");
    expect(run.facts.items.new).toMatchObject({ state: "later" });
    expect(run.labels.filter((label) => /^census|-new$/.test(label))).toEqual([]);
    expect(run.value.status).toBe("finished_begun");
  });
});

describe("how many agents work at once", () => {
  it("follows the service: fewer when many requests are lost and no more gets done, up to the given number again after", () => {
    const at = { size: 64, limit: 64, served: 200, lost: 0, finished: 10, finishedBefore: 10 };
    expect(nextSize(at)).toBe(64);
    expect(nextSize({ ...at, lost: 100 })).toBe(42);
    expect(nextSize({ ...at, lost: 60 })).toBe(49);
    expect(nextSize({ ...at, lost: 600 })).toBe(32);
    expect(nextSize({ ...at, lost: 100, finished: 12 })).toBe(64);
    expect(nextSize({ ...at, size: firstSize(64) })).toBe(40);
    // Near the size that was too much it feels its way.
    expect([40, 50, 54, 63, 64].map((size) => nextSize({ ...at, size, crowded: 64 }))).toEqual([44, 54, 55, 64, 64]);
    expect(nextSize({ ...at, size: 40, lost: 35 })).toBe(40);
    expect(nextSize({ ...at, served: 1, lost: 9 })).toBe(64);
  });

  it("gives the next free place to what repairs the target branch", async () => {
    const places = new Places(1);
    const order: string[] = [];
    const calls = new Calls({ call: async ({ label }) => (order.push(label), {}), places, journal: Journal.open("first"), log: () => undefined, wait: async () => undefined, signal: new AbortController().signal, first: (slug) => slug === "repair" });
    await places.take(0);
    const all = [["a", "Verify"], ["repair", "Implement"]].map(([item, phase]) => calls.step("", { label: item!, item, phase: phase!, schema: {} }));
    places.give();
    await Promise.all(all);
    expect(order).toEqual(["repair", "a"]);
  });

  it("starts whoever waits when places are added, and stops nobody when they are taken away", async () => {
    const places = new Places(1);
    await places.take(1);
    let started = false;
    const waiting = places.take(1).then(() => (started = true));
    places.resize(2);
    await waiting;
    expect(started).toBe(true);
    places.resize(1);
    expect(places.free).toBe(0);
    let third = false;
    void places.take(1).then(() => (third = true));
    places.give();
    await Promise.resolve();
    expect(third).toBe(false);
    places.give();
    await Promise.resolve();
    expect(third).toBe(true);
  });
});
