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
import { repository } from "../../packages/autodev/src/loop/git.ts";
import { Journal } from "../../packages/autodev/src/loop/journal.ts";
import { Places } from "../../packages/autodev/src/loop/places.ts";
import { nextSize } from "../../packages/autodev/src/loop/throttle.ts";
import { trunk } from "../../packages/autodev/src/loop/trunk.ts";
import type { Message } from "../../packages/autodev/src/loop/types.ts";
import { happy, ITEM, type Reply, runAutodev } from "../autodev-loop.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The quick check fails where left and right are together; the complete suite where the file `bad` is. */
const MERGE = { check: "! { test -f left && test -f right; } || { echo left and right clash; exit 1; }", suites: ["test ! -f bad || { echo 'test_total FAILED'; exit 1; }", "true"] };

function world(files: Record<string, Record<string, string>>, answers: Record<string, (tree: string, prompt: string) => unknown> = {}) {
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
  const its = trunk(dir, MERGE, { target: "dev", prefix: "autodev/" }, signal);
  const run = (args: object = {}, more: Parameters<typeof runAutodev>[2] = {}) => runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 4, backends: ["cpu"], merge: MERGE, target_branch: "dev", ...args }, reply, { repository: repository(dir), trunk: its, ...more });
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
    expect(run.labels.filter((label) => /^census|-new$/.test(label))).toEqual([]);
    expect(run.value.status).toBe("finished_begun");
  });
});

describe("how many agents work at once", () => {
  it("follows the service: fewer when many requests are lost and no more gets done, up to the given number again after", () => {
    const at = { size: 64, limit: 64, served: 200, lost: 0, finished: 10, finishedBefore: 10 };
    expect(nextSize(at)).toBe(64);
    expect(nextSize({ ...at, lost: 100 })).toBe(54);
    expect(nextSize({ ...at, lost: 100, finished: 12 })).toBe(64);
    expect(nextSize({ ...at, size: 40 })).toBe(44);
    expect(nextSize({ ...at, size: 40, lost: 35 })).toBe(40);
    expect(nextSize({ ...at, served: 1, lost: 9 })).toBe(64);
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
