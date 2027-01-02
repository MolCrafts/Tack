/**
 * Merging by program and testing afterwards (packages/spur/src/loop/trunk.ts),
 * on a real repository with stubbed agents that commit: clean merges, conflicts,
 * a set that fails together, and a merge the complete suites find out later.
 */
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Calls } from "../../packages/spur/src/loop/calls.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { Places } from "../../packages/spur/src/loop/places.ts";
import { firstSize, nextSize } from "../../packages/spur/src/loop/throttle.ts";
import type { Message } from "../../packages/spur/src/loop/types.ts";
import { EVIDENCE, happy, ITEM, mattersOf, REVIEWED, runSpur } from "../spur-loop.ts";
import { clearWorlds, MERGE, world, worlds } from "../spur-world.ts";

afterEach(clearWorlds);

describe("merging first and testing afterwards", () => {
  it("merges finished branches without an agent, proves the result with the suites, and marks it", async () => {
    const w = world({ a: { a: "1" }, b: { b: "1" } });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.labels.filter((label) => /^(deliver|merge|culprits)-/.test(label))).toEqual([]);
    expect(w.inDev()).toEqual(expect.arrayContaining(["a", "b"]));
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
    expect(run.facts.suite).toMatchObject({ ok: true, commit: w.git("rev-parse", "dev") });
    // The checkout that has the target branch follows it.
    expect(existsSync(join(w.dir, "a"))).toBe(true);
  });

  /** The worktree an agent was given for a merge. */
  const benchOf = (prompt: string) => /(\/\S+\/\.tack\/tmp\/(?:join|mend)-[\w-]+)/.exec(prompt)![1]!;
  /** Finished branches that all meet in one round: the census brings no more, and each is written before any is merged. */
  const together = (count: number) => {
    let here = 0;
    const all = Promise.withResolvers<undefined>();
    return () => ((here += 1) === count && all.resolve(undefined), all.promise);
  };

  it("combines all that is finished two by two, with one check for the whole, and keeps a merge of each", async () => {
    const slugs = ["a", "b", "c", "d", "e"];
    const w = world({});
    for (const slug of slugs) {
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
      w.commit(slug, { [slug]: "1" });
    }
    let checks = 0;
    const own = { ...w.trunk, check: (tree?: string) => ((checks += tree === undefined ? 1 : 0), w.trunk.check(tree)) };
    const verified = slugs.map((slug) => ({ slug, commit: w.git("rev-parse", `spur/${slug}`) }));
    const run = await w.run({ verified }, { trunk: own });
    expect([...run.value.landed].sort()).toEqual(slugs);
    expect(checks).toBe(1);
    expect(w.inDev()).toEqual(expect.arrayContaining(slugs));
    const subjects = w.git("log", "--format=%s", "--merges", "dev").split("\n");
    for (const slug of slugs) expect(subjects).toContain(`Merge branch 'spur/${slug}' into dev`);
    expect(run.labels.filter((label) => /^(merge|mend|impl|review)-/.test(label))).toEqual([]);
    // One of them can still be taken out by itself.
    const c = (await w.trunk.mergeOf("spur/c"))!;
    expect(await w.trunk.revert(c)).toBeUndefined();
    await w.trunk.land();
    expect(w.inDev()).not.toContain("c");
    expect(w.inDev()).toEqual(expect.arrayContaining(["a", "b", "d", "e"]));
  });

  it("has an agent settle a conflict where git stopped: nothing is written, reviewed or checked again for it", async () => {
    const wait = together(3);
    const w = world({ a: {}, b: {}, c: {} }, {
      "impl-": async (tree) => {
        const slug = tree.at(-1)!;
        w.git("worktree", "add", "-q", "-b", `spur/${slug}`, tree, "dev");
        w.commit(slug, slug === "c" ? { c: "1" } : { list: `one\n${slug}\n` });
        await wait();
        return { status: "green", summary: "", worktree_path: tree, branch: `spur/${slug}` };
      },
      "merge-": (_tree, prompt) => {
        writeFileSync(join(benchOf(prompt), "list"), "one\na\nb\n");
        w.at(benchOf(prompt), "add", "list");
        return { status: "green", summary: "both lines are kept" };
      },
    });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
    const asked = run.calls.filter((c) => c.label.startsWith("merge-"));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain("git merge conflicts in list");
    expect(asked[0]!.prompt).toContain("run no test and no check");
    expect(run.logs.some((line) => line.endsWith("merge settled: both lines are kept"))).toBe(true);
    expect(run.labels.filter((l) => /^(impl|review|repair)-/.test(l)).sort()).toEqual(["impl-a", "impl-b", "impl-c", "review-a", "review-b", "review-c"]);
    expect(w.git("show", "dev:list")).toBe("one\na\nb");
    // Nothing of it is left behind.
    expect(w.git("branch", "--list", "spur/join-*")).toBe("");
  });

  it("says at every moment where a finished branch is on its way in, without its wait starting anew", async () => {
    const w = world({ a: { a: "1" } });
    const seen: unknown[] = [];
    const run = await w.run({}, { onFact: (fact) => void (fact.fact === "item" && fact.merge !== undefined && seen.push([fact.merge, fact.state])) });
    expect(run.value.landed).toEqual(["a"]);
    expect(seen).toEqual([["combining", undefined], ["ready", undefined], ["checking", undefined]]);
    expect(run.facts.items.a!.merge).toBeUndefined();
  });

  it("mends on the piece what the check finds, and sends nobody back", async () => {
    const wait = together(3);
    const w = world({ a: {}, b: {}, c: {} }, {
      "impl-": async (tree) => {
        const slug = tree.at(-1)!;
        w.git("worktree", "add", "-q", "-b", `spur/${slug}`, tree, "dev");
        w.commit(slug, slug === "a" ? { left: "1" } : slug === "b" ? { right: "1" } : { c: "1" });
        await wait();
        return { status: "green", summary: "", worktree_path: tree, branch: `spur/${slug}` };
      },
      "merge-": (_tree, prompt) => {
        expect(prompt).toContain("left and right clash");
        w.at(benchOf(prompt), "mv", "right", "right2");
        return { status: "green", summary: "right is right2 now" };
      },
    });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
    expect(run.labels.filter((l) => l.startsWith("merge-"))).toHaveLength(1);
    expect(run.labels.filter((l) => /^(impl|review|repair)-/.test(l))).toHaveLength(6);
    expect(w.inDev()).toEqual(expect.arrayContaining(["left", "right2", "c"]));
  });

  it("does not take a merge that still has a conflict in it, and gives only that branch back when nobody settles it", async () => {
    const wait = together(2);
    let given = 0;
    const w = world({ a: {}, b: {} }, {
      "impl-": async (tree, prompt) => {
        const slug = tree.at(-1)!;
        if (!prompt.includes("GO ON WITH")) {
          w.git("worktree", "add", "-q", "-b", `spur/${slug}`, tree, "dev");
          w.commit(slug, { list: `one\n${slug}\n` });
          await wait();
        } else given += 1;
        return { status: "green", summary: "", worktree_path: tree, branch: `spur/${slug}` };
      },
      // It says that it is done, and it is not.
      "merge-": () => ({ status: "green", summary: "done" }),
    });
    const run = await w.run({ max_item_attempts: 1 });
    // One of them is in as it is; the other conflicts with it, and is the only one that did not get in.
    expect(run.value.landed).toHaveLength(1);
    expect(given).toBe(0);
    expect(w.git("show", "dev:list")).not.toContain("<<<<");
    expect(run.labels.filter((l) => l.startsWith("merge-"))).toHaveLength(3);
  });

  it("begins a merge anew where one was cut off, and lets one that git fails on hold up no other", async () => {
    const w = world({});
    const slugs = ["a", "b", "c"];
    for (const slug of slugs) {
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
      w.commit(slug, slug === "c" ? { c: "1" } : { list: `one\n${slug}\n`, [slug]: "1" });
    }
    const first = await w.trunk.open("spur/a", "spur/b", "both");
    if (!("dir" in first)) throw new Error("it has to stop");
    w.at(first.dir, "reset", "-q", "--hard");
    writeFileSync(join(first.dir, "b"), "left over");
    writeFileSync(w.at(first.dir, "rev-parse", "--path-format=absolute", "--git-path", "index.lock"), "");
    expect(await w.trunk.open("spur/a", "spur/b", "both")).toMatchObject({ files: ["list"] });

    let opened = 0;
    const verified = slugs.map((slug) => ({ slug, commit: w.git("rev-parse", `spur/${slug}`) }));
    const open: typeof w.trunk.open = async (left, right, message) => {
      if ((opened += 1) === 1) throw new Error("the disk was full");
      const result = await w.trunk.open(left, right, message);
      if ("commit" in result) return result;
      writeFileSync(join(result.dir, "list"), "one\nboth\n");
      return { commit: (await w.trunk.seal(result.dir, message, result.files, [left, right]))!, joined: ["list"] };
    };
    const run = await w.run({ verified }, { trunk: { ...w.trunk, open } });
    expect([...run.value.landed].sort()).toEqual(slugs);
    expect(run.logs.some((line) => line.includes("not settled (1/3): the disk was full"))).toBe(true);
    expect(opened).toBe(2);
  });

  it("makes its worktree anew where taking it away was cut off", async () => {
    const w = world({});
    w.git("worktree", "add", "-q", "-b", "spur/a", w.treeOf("a"), "dev");
    w.commit("a", { a: "1" });
    await w.trunk.stand("spur/a");
    const dir = w.git("worktree", "list", "--porcelain").match(/^worktree (.*merge-queue)$/m)![1]!;
    // git forgot the worktree, and its files stayed.
    rmSync(join(dir, ".git"));
    w.git("worktree", "prune");
    expect(existsSync(dir)).toBe(true);
    await w.trunk.stand("spur/a");
    expect(w.at(dir, "rev-parse", "HEAD")).toBe(w.git("rev-parse", "spur/a"));
  });

  it("leaves only the branch behind that has a conflict nobody settles: the others go in together", async () => {
    const w = world({}, { "merge-": () => ({ status: "red", summary: "they cannot both hold" }) });
    // a, b and c are one piece before d and e come: d conflicts with a, and e with nothing.
    const slugs = ["a", "b", "c", "d", "e"];
    for (const slug of slugs) {
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
      w.commit(slug, slug === "a" || slug === "d" ? { list: `one\n${slug}\n` } : { [slug]: "1" });
    }
    let checks = 0;
    const own = { ...w.trunk, check: (tree?: string) => ((checks += tree === undefined ? 1 : 0), w.trunk.check(tree)) };
    const verified = slugs.map((slug) => ({ slug, commit: w.git("rev-parse", `spur/${slug}`) }));
    const run = await w.run({ verified, max_item_attempts: 1 }, { trunk: own });
    expect(run.value.landed).toHaveLength(4);
    expect(run.value.landed).toEqual(expect.arrayContaining(["b", "c", "e"]));
    expect(checks).toBeLessThanOrEqual(2);
  });

  it("brings the others in while a conflict is being settled", async () => {
    const slugs = ["a", "b", "c", "d"];
    const inside = Promise.withResolvers<undefined>();
    const w = world({}, {
      "merge-": async (_tree, prompt) => {
        // It answers only once the others are in the target branch.
        await inside.promise;
        writeFileSync(join(benchOf(prompt), "list"), "one\nboth\n");
        return { status: "green", summary: "both" };
      },
    });
    for (const slug of slugs) {
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
      w.commit(slug, slug === "a" || slug === "d" ? { list: `one\n${slug}\n` } : { [slug]: "1" });
    }
    const verified = slugs.map((slug) => ({ slug, commit: w.git("rev-parse", `spur/${slug}`) }));
    const landed: number[] = [];
    const land = async () => {
      const result = await w.trunk.land();
      landed.push(["b", "c"].filter((name) => w.inDev().includes(name)).length);
      inside.resolve(undefined);
      return result;
    };
    const run = await w.run({ verified }, { trunk: { ...w.trunk, land } });
    expect([...run.value.landed].sort()).toEqual(slugs);
    expect(run.labels.filter((l) => l.startsWith("merge-"))).toHaveLength(1);
    expect(landed.length).toBeGreaterThan(1);
    expect(w.git("show", "dev:list")).toBe("one\nboth");
  });

  it("keeps how a conflict was settled: git settles the same one again without an agent", async () => {
    const w = world({ a: { list: "one\na\n" }, b: { list: "one\nb\n" } });
    for (const slug of ["a", "b"]) {
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
      w.commit(slug, { list: `one\n${slug}\n` });
    }
    expect(await w.trunk.combine("spur/a", "spur/b", "both")).toBeUndefined();
    const first = await w.trunk.open("spur/a", "spur/b", "both");
    if (!("dir" in first)) throw new Error("it has to stop");
    writeFileSync(join(first.dir, "list"), "one\na\nb\n");
    const sealed = await w.trunk.seal(first.dir, "both", first.files, ["spur/a", "spur/b"]);
    expect(w.git("show", `${sealed}:list`)).toBe("one\na\nb");
    const second = await w.trunk.open("spur/a", "spur/b", "both again");
    if (!("commit" in second)) throw new Error("git knows it already");
    expect(w.git("show", `${second.commit}:list`)).toBe("one\na\nb");
  });

  it("tests a commit that somebody made on the target branch before it looks for who broke the one before", async () => {
    const w = world({ a: { a: "1", bad: "1" } }, { "culprits-": () => { throw new Error("nobody has to look"); } }, {
      ...MERGE,
      // Somebody repairs it while the suites run.
      suites: ["test ! -f bad || { git -C ../../.. rm -q bad && git -C ../../.. commit -qm repaired; echo 'test_total FAILED'; exit 1; }"],
    });
    const run = await w.run();
    expect(run.labels.filter((label) => label.startsWith("culprits-"))).toEqual([]);
    expect(run.logs.some((line) => line.includes("tested again first"))).toBe(true);
    expect(run.value.landed).toEqual(["a"]);
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
  });

  it("takes no merge out when somebody repaired the target branch during the search for who broke it", async () => {
    const w = world({ a: { a: "1", bad: "1" } }, {
      "culprits-": () => {
        w.git("rm", "-q", "bad");
        w.git("commit", "-qm", "repaired");
        return { cause: "branches", summary: "a breaks test_total", culprits: [{ slug: "a", why: "test_total: remove bad" }] };
      },
    }, { ...MERGE, suites: ["test ! -f bad || { echo 'test_total FAILED'; exit 1; }"] });
    const run = await w.run();
    expect(run.labels.filter((label) => label.startsWith("culprits-"))).toHaveLength(1);
    expect(run.logs.some((line) => line.includes("tested again first"))).toBe(true);
    expect(run.logs.some((line) => line.includes("taken out"))).toBe(false);
    expect(run.value.landed).toEqual(["a"]);
    expect(w.inDev()).toContain("a");
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
  });

  it("looks for nobody when the target was broken before the run merged anything, and tests it again once it is repaired", async () => {
    const w: ReturnType<typeof world> = world({ a: { a: "1" } }, {
      "impl-a": () => {
        w.git("rm", "-q", "bad-b");
        w.git("commit", "-qm", "repaired by somebody else");
        w.git("worktree", "add", "-q", "-b", "spur/a", w.treeOf("a"), "dev");
        w.commit("a", { a: "1" });
        return { status: "green", summary: "", worktree_path: w.treeOf("a"), branch: "spur/a" };
      },
    }, { check: "true", suites: ["test ! -f bad-b"] });
    writeFileSync(join(w.dir, "bad-b"), "1");
    w.git("add", "bad-b");
    w.git("commit", "-qm", "b");
    const run = await w.run();
    expect(run.logs.filter((line) => line.includes("nothing that this run merged is in it"))).not.toEqual([]);
    expect(run.labels.filter((l) => l.startsWith("culprits-"))).toEqual([]);
    expect(run.value.landed).toEqual(["a"]);
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
  });

  it("keeps the lines two branches added to a shared file without an agent, and still runs the quick check on them", async () => {
    const files = { a: { list: "one\ntwo\n" }, b: { list: "one\nthree\n" } };
    const w = world(files, {}, { ...MERGE, check: "test $(wc -l < list) -le 3" }, ["list"]);
    const run = await w.run({ merge_batch: 2, shared_files: ["list"] });
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.labels.filter((label) => label.startsWith("merge-"))).toEqual([]);
    expect(run.logs.some((line) => line.endsWith("merge settled: both sides only added to list: both kept"))).toBe(true);
    expect(w.git("show", "dev:list").split("\n").sort()).toEqual(["one", "three", "two"]);
    expect(w.git("log", "--format=%s", "--merges", "dev").split("\n").sort()).toEqual(expect.arrayContaining(["Merge branch 'spur/a' into dev", "Merge branch 'spur/b' into dev"]));

    // What the program joined and the check refuses goes to an agent.
    const strict = world(files, { "merge-": (_tree, prompt) => {
      writeFileSync(join(benchOf(prompt), "list"), "one\nboth\n");
      return { status: "green", summary: "one line for both" };
    } }, { ...MERGE, check: "test $(wc -l < list) -le 2" }, ["list"]);
    const other = await strict.run({ merge_batch: 2, shared_files: ["list"] });
    expect([...other.value.landed].sort()).toEqual(["a", "b"]);
    expect(other.labels.filter((label) => label.startsWith("merge-"))).toHaveLength(1);
    expect(strict.git("show", "dev:list")).toBe("one\nboth");
  });

  it("says what others commit to the target branch, and by whom, and not what it did there itself", async () => {
    const w: ReturnType<typeof world> = world({ a: { a: "1" }, b: { b: "1" } }, {
      "impl-b": (tree) => {
        writeFileSync(join(w.dir, "theirs"), "1");
        w.git("add", "theirs");
        w.git("commit", "-qm", "straight to dev", "--author", "Somebody Else <s@e>");
        w.git("worktree", "add", "-q", "-b", "spur/b", tree, "dev");
        w.commit("b", { b: "1" });
        return { status: "green", summary: "", worktree_path: tree, branch: "spur/b" };
      },
    });
    const run = await w.run();
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    const theirs = [{ commit: expect.any(String), author: "Somebody Else", subject: "straight to dev" }];
    expect(run.facts.outside).toEqual(theirs);
    expect(run.value).toMatchObject({ outside: theirs });
    expect(run.logs.filter((line) => line.includes("this run did not make"))).toHaveLength(1);
  });

  it("says so when the complete suites take much longer than at first", async () => {
    const real = Date.now;
    let ahead = 0;
    const clock = rs.spyOn(Date, "now").mockImplementation(() => real() + ahead);
    try {
      const w = world({ a: { a: "1" } });
      const journal = Journal.open("slow");
      journal.write({ e: "suite", commit: "0", ok: true, reds: 0, minutes: 10 });
      const own = { ...w.trunk, test: async (commit: string) => ((ahead += 29 * 60_000), w.trunk.test(commit)) };
      const run = await w.run({}, { journal, trunk: own });
      expect(run.logs.filter((line) => line.startsWith("the complete suites take 29 min, 10 at first"))).toHaveLength(1);
      expect(run.facts.suite).toMatchObject({ minutes: 29 });
    } finally {
      clock.mockRestore();
    }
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
          w.at(suite, "revert", "--no-commit", "-m", "1", w.git("log", "--merges", "--format=%H", "--grep=spur/b", "dev").split("\n")[0]!);
          return { cause: "branches", summary: "b breaks test_total", culprits: [{ slug: "b", why: "test_total: remove bad" }] };
        },
        "impl-b": (tree, prompt) => {
          if (!prompt.includes("GO ON WITH")) {
            w.git("worktree", "add", "-q", "-b", "spur/b", tree, "dev");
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
          return { status: "green", summary: "", worktree_path: tree, branch: "spur/b" };
        },
      },
    );
    const dir = mkdtempSync(join(tmpdir(), "spur-trunk-journal-"));
    worlds.push(dir);
    const journal = Journal.open("one", { dir });
    const run = await w.run({ max_waves: 2 }, { journal });
    expect(fixed).toBe(true);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    expect(run.facts.items.b).toMatchObject({ state: "merged", attempt: 2 });
    expect(w.inDev()).toEqual(expect.arrayContaining(["a", "b"]));
    expect(w.inDev()).not.toContain("bad");
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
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
      w.git("worktree", "add", "-q", "-b", `spur/${slug}`, tree, "dev");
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
          if (!prompt.includes("GO ON WITH")) begin("b", tree, { list: "b", "bad-b": "1" });
          else expect(prompt).toContain("has not been reviewed: bad-b is gone");
          return { status: "green", summary: "", worktree_path: tree, branch: "spur/b" };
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
          if (!prompt.includes("GO ON WITH")) {
            await found.promise;
            begin("d", tree, { "bad-d": "1", d: "1" });
          } else repair("d", tree, prompt);
          return { status: "green", summary: "", worktree_path: tree, branch: "spur/d" };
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
    // Merged as soon as it was repaired; reviewed after that.
    const at = (label: string) => run.labels.lastIndexOf(label);
    expect(run.labels.filter((label) => label.startsWith("mend-"))).toEqual(["mend-b"]);
    expect(at("review-b")).toBeGreaterThan(at("mend-b"));
    expect(run.logs.filter((line) => line.startsWith("merged b "))).toHaveLength(3);
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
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
    w.git("worktree", "add", "-q", "-b", "spur/b", w.treeOf("b"), "dev");
    w.commit("b", { "bad-b": "1" });
    await w.trunk.test(w.git("rev-parse", "dev"));
    w.git("merge", "-q", "--no-ff", "--no-edit", "spur/b");
    const journal = Journal.open("cut");
    journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug: "b" }, round: 1 });
    journal.write({ e: "settled", settled: { slug: "b", outcome: "merged", wave: 1, worktree: w.treeOf("b"), note: { slug: "b", kind: "capability", branch: "spur/b", merge: w.git("rev-parse", "dev"), closes: [] } } });
    journal.write({ e: "broken", slug: "b", tests: ["bad-b"], why: "bad-b" });
    const run = await w.run({}, { journal });
    expect(run.labels.filter((label) => /^(mend|culprits)-/.test(label))).toEqual(["mend-b"]);
    expect(w.git("rev-parse", "spur/green")).toBe(w.git("rev-parse", "dev"));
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

  it("runs the check once the reviewer is through, has the author repair what it finds, and the reviewer look at that", async () => {
    const w = world({ a: { left: "1", right: "1" } }, { "repair-a": (tree) => (w.at(tree, "rm", "-q", "right"), w.commit("a", {}, "fix"), { status: "green", summary: "" }) });
    const run = await w.run();
    expect(run.labels.filter((l) => l.includes("-a"))).toEqual(["impl-a", "review-a", "repair-a-r1", "review-a-r1"]);
    expect(run.value.landed).toEqual(["a"]);
  });

  it("does not check the same files twice: at the merge only where the target branch moved, or the branch did", async () => {
    // Every run of the check leaves the name of its directory outside git.
    const count = "echo $(basename $PWD) >> $(dirname $(git rev-parse --path-format=absolute --git-common-dir))/.tack/checks";
    const checks = (w: ReturnType<typeof world>) => readFileSync(join(w.dir, ".tack", "checks"), "utf8").trim().split("\n");
    const still = world({ a: { a: "1" } }, {}, { ...MERGE, check: count });
    expect((await still.run()).value.landed).toEqual(["a"]);
    expect(checks(still)).toEqual(["a"]);

    // Somebody commits to dev while it is reviewed: the merged files are others than those that were checked.
    const moved: ReturnType<typeof world> = world({ a: { a: "1" } }, { "review-a": () => (moved.git("commit", "-q", "--allow-empty", "-m", "nothing changed"), writeFileSync(join(moved.dir, "theirs"), "1"), moved.git("add", "theirs"), moved.git("commit", "-qm", "theirs"), REVIEWED) }, { ...MERGE, check: count });
    expect((await moved.run()).value.landed).toEqual(["a"]);
    expect(checks(moved)).toEqual(["a", "merge-queue"]);

    // What is not committed was checked with the rest and is not merged: that check proves nothing.
    const dirty: ReturnType<typeof world> = world({ a: {} }, { "impl-a": (tree) => {
      dirty.git("worktree", "add", "-q", "-b", "spur/a", tree, "dev");
      dirty.commit("a", { a: "1" });
      writeFileSync(join(tree, "forgotten"), "1");
      return { status: "green", summary: "", worktree_path: tree, branch: "spur/a" };
    } }, { ...MERGE, check: count });
    expect((await dirty.run()).value.landed).toEqual(["a"]);
    expect(checks(dirty)).toEqual(["a", "merge-queue"]);
  });

  it("does not run it again when carried on behind it: the worktree holds what the later step was doing", async () => {
    // The check would fail now: the step that was cut off had written half of something.
    const w = world({ a: { a: "1" } }, { "review-a": (tree) => (writeFileSync(join(tree, "left"), ""), writeFileSync(join(tree, "right"), ""), stop.abort("restart"), Promise.reject(new Error("cut off"))) });
    const stop = new AbortController();
    const dir = mkdtempSync(join(tmpdir(), "spur-trunk-journal-"));
    worlds.push(dir);
    const first = Journal.open("one", { dir });
    await expect(w.run({}, { journal: first, signal: stop.signal })).rejects.toBe("restart");
    first.close();
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await w.run({}, { journal: second });
    second.close();
    expect(rest.labels.filter((l) => l.startsWith("repair-"))).toEqual([]);
    expect(rest.logs.filter((line) => line.includes("quick check"))).toEqual([]);
  });
});

describe("what keeps branches from meeting", () => {
  it("splits a file that branches conflict in again and again", async () => {
    const files = { a: { list: "one\n2\n" }, b: { list: "one\n3\n" }, c: { list: "one\n4\n" } };
    const w = world(files, { "merge-": (_tree, prompt) => {
      writeFileSync(join(/(\/\S+\/\.tack\/tmp\/join-[\w-]+)/.exec(prompt)![1]!, "list"), "one\nmore\n");
      return { status: "green", summary: "both added" };
    } });
    const run = await w.run({ split_after: 2 });
    expect(run.logs).toContain("list was in conflict 2 times: it is split");
    expect(run.facts.items["split-list"]).toMatchObject({ backends: ["cpu"] });
  });

  it("does not count a file the target branch no longer has", async () => {
    const w = world({ a: { list: "one\n2\n" } });
    w.git("worktree", "add", "-q", "-b", "spur/a", w.treeOf("a"), "dev");
    w.commit("a", { list: "one\n2\n" });
    w.git("rm", "-q", "list");
    w.git("commit", "-qm", "split the list");
    expect(await w.trunk.open("dev", "spur/a", "a")).toMatchObject({ files: ["list"], standing: [] });
  });

  /** Three that meet in one file, and others that a free place can go to while one of them waits. */
  const OWN = ["a", "b", "c"];
  const OTHERS = ["d", "e", "f", "g"];

  const all = [...OWN, ...OTHERS];
  const mergesAll = { deliver: (prompt: string) => ({ status: "ok", summary: "", merged: all.filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) };

  it("keeps others from a file while it is split, and gives their places to the rest", async () => {
    const items = all.map((slug) => ({ ...ITEM, slug: slug === "a" ? "split-a" : slug, ...(slug === "a" && { kind: "refactor", files: "src/scf.py" }), ...(OWN.includes(slug) && { touches: ["src/scf.py"] }) }));
    const run = await runSpur({ max_waves: 1, agents: 4, research_ahead: 9 }, happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: items.map(({ slug }) => slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items));
    expect(run.logs.filter((line) => line.startsWith("waiting"))).toEqual(["waiting b: split-a is changing src/scf.py", "waiting c: split-a is changing src/scf.py"]);
    const written = run.labels.filter((label) => label.startsWith("impl-"));
    expect(written.slice(0, 4)).toEqual(["impl-split-a", "impl-d", "impl-e", "impl-f"]);
    expect([...run.value.landed].sort()).toEqual([...all.slice(1), "split-a"]);
  });

  it("divides files that several new items name, before any of them begins", async () => {
    const items = all.map((slug) => ({ ...ITEM, slug, ...(OWN.includes(slug) && { touches: ["src/scf.py", "src/scf.h"] }) }));
    const slugs = [...all, "split-w1"];
    const reply = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items);
    const run = await runSpur({ max_waves: 1, agents: 4, research_ahead: 9 }, reply);
    expect(run.logs).toContain("3 waiting items name the same 2 files: split-w1 divides them first (src/scf.py, src/scf.h)");
    expect(run.facts.items["split-w1"]).toMatchObject({ backends: ["cpu"] });
    const written = run.labels.filter((label) => label.startsWith("impl-"));
    expect(written[0]).toBe("impl-split-w1");
    const merged = run.logs.findIndex((line) => line.startsWith("merged split-w1"));
    for (const slug of OWN) expect(run.logs.findIndex((line) => line.startsWith(`writing ${slug}:`))).toBeGreaterThan(merged);
    expect([...run.value.landed].sort()).toEqual([...slugs].sort());
    expect((await runSpur({ max_waves: 1, agents: 4, research_ahead: 9, split_before: 4 }, happy(mergesAll, items))).facts.items["split-w1"]).toBeUndefined();
  });

  it("leaves no place empty because two items change the same file: git merges it", async () => {
    const items = ["a", "b"].map((slug) => ({ ...ITEM, slug, touches: ["src/hf.py"] }));
    const base = happy(mergesAll, items);
    const both = Promise.withResolvers<undefined>();
    let begun = 0;
    // Three rounds are allowed and gaps remain: nobody waits for a census to bring something else either.
    const run = await runSpur({ agents: 4, max_waves: 3 }, async (prompt, label) => {
      if (label.startsWith("impl-")) {
        if ((begun += 1) === 2) both.resolve(undefined);
        await Promise.race([both.promise, new Promise((_, no) => setTimeout(() => no(new Error("the second one never began")), 5_000))]);
      }
      return base(prompt, label);
    });
    expect(begun).toBe(2);
    expect(run.logs.filter((line) => line.startsWith("waiting"))).toEqual([]);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
  });

  it("merges the CPU path of a capability first and goes on with the other backends from there", async () => {
    const order: string[] = [];
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["df-mp2", "df-mp2-cuda"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });
    const run = await runSpur({ max_waves: 1, cpu_first: true, backends: ["cpu", "cuda"] }, (prompt, label) => (order.push(label), base(prompt, label)));
    expect(run.value.landed).toEqual(["df-mp2", "df-mp2-cuda"]);
    expect(order.indexOf("impl-df-mp2-cuda")).toBeGreaterThan(order.indexOf("deliver-w1"));
    const prompt = (label: string) => run.calls.find((call) => call.label === label)!.prompt;
    expect(prompt("impl-df-mp2")).not.toContain("It has to run on");
    expect(prompt("impl-df-mp2-cuda")).toContain("It has to run on cuda");
  });

  it("takes more work while it is going", async () => {
    let tell!: (message: Message) => string;
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["df-mp2", "extra"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });
    const run = await runSpur({ max_waves: 1 }, (prompt, label) => {
      if (label === "impl-df-mp2") expect(tell({ kind: "add", items: [{ ...ITEM, slug: "extra" } as never, ITEM as never] })).toBe("1 items added; the run has already: df-mp2");
      return base(prompt, label);
    }, { receive: (listener) => (tell = listener) });
    expect([...run.value.landed].sort()).toEqual(["df-mp2", "extra"]);
  });

  it("takes an item up again that it had given up, on its kept branch, when a person asks for it", async () => {
    let tell!: (message: Message) => string;
    const journal = Journal.open("again");
    const items = [ITEM, { ...ITEM, slug: "other" }, { ...ITEM, slug: "after", after: ["df-mp2"] }] as (typeof ITEM)[];
    const base = happy({
      "review-df-mp2": () => ({ ...REVIEWED, status: journal.written().some((entry) => entry.e === "settled" && entry.retry !== undefined) ? "green" : "red" }),
      "lead-": (prompt) => ({ rulings: mattersOf(prompt).map(({ id, kind }) => ({ id, decision: kind === "merge" ? "accept" : id.startsWith("df-mp2/") && kind === "stuck" ? "give_up" : "go_on", text: "it waits" })) }),
      deliver: (prompt) => ({ status: "ok", summary: "", merged: items.map(({ slug }) => slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }),
    }, items);
    const run = await runSpur({ max_waves: 1, agents: 3 }, async (prompt, label) => {
      if (label === "impl-other") {
        while (!journal.written().some((entry) => entry.e === "settled" && entry.settled.outcome === "blocked")) await new Promise((next) => setTimeout(next, 1));
        expect(tell({ kind: "add", items: [ITEM as never] })).toBe("1 items added");
      }
      return base(prompt, label);
    }, { receive: (listener) => (tell = listener), journal });
    expect([...run.value.landed].sort()).toEqual(["after", "df-mp2", "other"]);
    const again = run.calls.filter(({ label }) => label === "impl-df-mp2").at(-1)!.prompt;
    expect(again).toContain("GO ON WITH df-mp2 on its branch spur/df-mp2");
    expect(again).toContain("a person asks for it all the same");
  });

  it("leaves the tooling of an earlier part of the run out when it takes none", async () => {
    const journal = Journal.open("tools");
    journal.write({ e: "queued", item: { ...ITEM, slug: "tool", kind: "tooling" }, round: 1 });
    const run = await runSpur({ max_waves: 1, agents: 2, tooling: false }, happy({ census: () => ({ gaps_remaining: 0, items: [], summary: "" }) }), { journal });
    expect(run.logs).toContain("tool: left out: this run takes no tooling");
    expect(run.labels.filter((label) => label.endsWith("-tool"))).toEqual([]);
  });

  it("finishes what was begun before it starts anything new", async () => {
    const journal = Journal.open("unfinished");
    for (const slug of ["new-1", "new-2", "old-1", "old-2"]) journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug }, round: 1 });
    for (const slug of ["old-1", "old-2"]) {
      journal.write({ e: "answer", key: `${slug}/0/claim`, value: { id: `${slug}/0/claim`, decision: "go_on", text: "" } });
      journal.write({ e: "answer", key: `${slug}/0/impl-${slug}`, value: { status: "green", summary: "", ...EVIDENCE, worktree_path: `/w/${slug}`, branch: `spur/${slug}` } });
    }
    const run = await runSpur({ max_waves: 1, agents: 2 }, happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["new-1", "new-2", "old-1", "old-2"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }), census: () => ({ gaps_remaining: 0, items: [], summary: "" }) }), { journal });
    expect(run.labels.filter((label) => /^(impl|review)-/.test(label)).slice(0, 2).sort()).toEqual(["review-old-1", "review-old-2"]);
    const firstNew = run.labels.findIndex((label) => label.startsWith("impl-new"));
    expect(firstNew).toBeGreaterThan(run.labels.findIndex((label) => label.startsWith("review-old")));
    expect([...run.value.landed].sort()).toEqual(["new-1", "new-2", "old-1", "old-2"]);
  });

  it("hands the times the worker took to whoever confirms them, and says nothing of times where no speed is asked for", async () => {
    const cpu = { backend: "cpu", built: true, ran: true, t_s: 4.25, threads: 8 };
    const impl = () => ({ status: "green", summary: "", branch: "spur/df-mp2", head_sha: "aaa111", backends: [cpu], t_oracle_s: 8.5, oracle_threads: 8 });
    const prompt = async (args: object) => (await runSpur({ max_waves: 1, backends: ["cpu"], ...args }, happy({ impl }))).calls.find((call) => call.label === "review-df-mp2")!.prompt;
    expect(await prompt({ oracle: "B" })).toContain('"backends":[{"backend":"cpu","built":true,"ran":true,"t_s":4.25,"threads":8}],"t_oracle_s":8.5,"oracle_threads":8');
    expect(await prompt({})).not.toContain("4.25");
  });

  it("tries again after the last census what another item waits for or its lead sends back, and nothing else", async () => {
    const items = [{ ...ITEM, slug: "a" }, { ...ITEM, slug: "b", after: ["a"] }, { ...ITEM, slug: "c" }, { ...ITEM, slug: "d" }];
    const tried: string[] = [];
    const base = happy({
      ...mergesAll,
      // Only d's lead has a word on what stopped it.
      "lead-": (prompt) => ({ rulings: mattersOf(prompt).flatMap(({ id, kind }) => (kind !== "stuck" ? [{ id, decision: kind === "merge" ? "accept" : "go_on", text: "" }] : id.startsWith("d/") ? [{ id, decision: "go_on", text: "ask nobody" }] : [])) }),
    }, items);
    const run = await runSpur({ agents: 4, max_waves: 1, max_repair_rounds: 0, forbidden_commands: ["gh"] }, (prompt, label) => {
      const answer = base(prompt, label);
      if (!label.startsWith("review-")) return answer;
      const slug = label.slice(7, 8);
      tried.push(slug);
      return { ...(answer as object), test_commands: tried.filter((one) => one === slug).length === 1 && slug !== "b" ? "cd x && /usr/bin/gh pr view" : "ctest # every error is caught" };
    });
    expect([...run.value.landed].sort()).toEqual(["a", "b", "d"]);
    expect(run.logs.some((line) => line.startsWith("a: continues next (attempt 2/"))).toBe(true);
    expect(run.logs.some((line) => line.startsWith("c: left for the next run, no census is to come: the review ran a forbidden command: gh"))).toBe(true);
    expect(run.calls.findLast(({ label }) => label === "impl-d")!.prompt).toContain("ITS LEAD: ask nobody");
  });

  it("with new_items off finishes what was begun, starts nothing else and ends", async () => {
    const journal = Journal.open("closing");
    for (const slug of ["old", "read", "new"]) journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug }, round: 1 });
    journal.write({ e: "queued", item: { ...ITEM, kind: "capability", slug: "branch", continue_branch: "spur/branch" }, round: 1 });
    for (const slug of ["old", "read"]) journal.write({ e: "answer", key: `${slug}/0/claim`, value: { id: `${slug}/0/claim`, decision: "go_on", text: "" } });
    journal.write({ e: "answer", key: "old/0/impl-old", value: { status: "green", summary: "", ...EVIDENCE, worktree_path: "/wt/old", branch: "spur/old" } });
    const run = await runSpur({ agents: 4, new_items: false, cpu_first: true }, happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: ["old", "branch"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }), { journal });
    expect([...run.value.landed].sort()).toEqual(["branch", "old"]);
    expect(run.logs).toContain("new: left for later: nobody has begun it");
    expect(run.logs).toContain("read: left for later: nobody has begun it");
    for (const slug of ["new", "read"]) expect(run.facts.items[slug]).toMatchObject({ state: "later" });
    expect(run.labels.filter((label) => /^census|-(new|read)$|^impl-old$/.test(label))).toEqual([]);
    expect(run.value.status).toBe("finished_begun");
  });
});

describe("how many agents work at once", () => {
  it("follows the service: fewer when many requests are lost and no more gets done, up to the given number again after", () => {
    const at = { size: 64, limit: 64, served: 200, lost: 0, finished: 10, finishedBefore: 10, silent: 0 };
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
    // Five agents at long steps ask seldom: all of a few requests answered is enough to let another begin, none asked says nothing.
    expect(nextSize({ ...at, size: 5, limit: 10, served: 4, lost: 0 })).toBe(7);
    expect(nextSize({ ...at, size: 5, limit: 10, served: 4, lost: 1 })).toBe(5);
    expect(nextSize({ ...at, size: 5, limit: 10, served: 0, lost: 0 })).toBe(5);
  });

  it("goes on with as many as before when it is carried on, and never with more than it may", async () => {
    const traffic = () => ({ served: 0, lost: 0 });
    const sizes = async (journal: Journal | undefined, agents: number) => (await runSpur({ max_waves: 1, agents }, happy(), { traffic, ...(journal && { journal }) })).facts.places?.map(({ size }) => size);
    const kept = () => {
      const journal = Journal.open("kept");
      journal.write({ e: "places", size: 14 });
      return journal;
    };
    expect(await sizes(undefined, 16)).toEqual([8]);
    expect(await sizes(kept(), 16)).toEqual([14]);
    expect(await sizes(kept(), 10)).toBeUndefined();
  });

  it("gives the next free place to what repairs the target branch", async () => {
    const places = new Places(1);
    const order: string[] = [];
    const calls = new Calls({ call: async ({ label }) => (order.push(label), {}), places, journal: Journal.open("first"), log: () => undefined, wait: async () => undefined, signal: new AbortController().signal, first: (slug) => slug === "repair", effort: () => undefined, queued: () => undefined, onFatal: () => undefined });
    await places.take(0);
    const all = [["a", "Review"], ["repair", "Implement"]].map(([item, phase]) => calls.step("", { label: item!, item, phase: phase!, schema: {} }, item!));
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
