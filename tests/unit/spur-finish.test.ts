/** The last stage: an item that ended leaves its commits and its evidence, and nothing else. */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Finish, finisher, type Finisher, ownerOf, remoteScript } from "../../packages/spur/src/loop/finish.ts";
import { happy, ITEM, NOTHING_LEFT, runSpur, settingsOf } from "../spur-loop.ts";
import { clearWorlds, world } from "../spur-world.ts";

const molq = { command: "molq", cluster: "lavas" };
const NONE = JSON.stringify({ result: { snapshots: [] } });

/** A repository on `dev` with a worktree per branch: `merged` ones are in dev, the others are not. */
function repo(merged: string[], open: string[] = []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "finish-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "dev");
  writeFileSync(join(dir, ".gitignore"), "build/\n.tack/\n*.prof\n");
  git("add", ".");
  git("commit", "-qm", "init");
  const tree = (slug: string) => join(dir, ".tack", "worktrees", slug);
  for (const slug of [...merged, ...open]) {
    git("worktree", "add", "-q", "-b", `spur/${slug}`, tree(slug));
    writeFileSync(join(tree(slug), `${slug}.txt`), slug);
    git("-C", tree(slug), "add", ".");
    git("-C", tree(slug), "commit", "-qm", slug);
    mkdirSync(join(tree(slug), "build"));
    writeFileSync(join(tree(slug), "build", "a.o"), "x");
    if (merged.includes(slug)) git("merge", "-q", "--no-ff", "-m", `merge ${slug}`, `spur/${slug}`);
  }
  return { dir, git, tree, branches: () => git("branch", "--format=%(refname:short)").trim().split("\n") };
}

const ask = (items: Finish["items"], more: Partial<Finish> = {}): Finish => ({ items, root: "/tmp/tack-work/unit-test-none", target: "dev", others: [], keep: ["dev", "spur/merge-queue"], evidenceRoot: "<repo>/.tack/spur/evidence/x", clusters: [], ...more });

describe("the last stage of an item", () => {
  it("removes worktree, builds and branch of a merged item, and keeps the branch of one that is not", async () => {
    const r = repo(["mp2"], ["ccsd", "other"]);
    const { left } = await finisher(r.dir, molq, async () => NONE).finish(ask([{ slug: "mp2", branch: "spur/mp2", merged: true }, { slug: "ccsd", worktree: r.tree("ccsd") }]));
    expect(left).toEqual([]);
    expect(r.branches()).toEqual(["dev", "spur/ccsd", "spur/other"]);
    expect(["mp2", "ccsd", "other"].map((slug) => existsSync(r.tree(slug)))).toEqual([false, false, true]);
    expect(r.git("worktree", "list").trim().split("\n")).toHaveLength(2);
  });

  it("keeps uncommitted work of a merged item as a patch, and the worktree of one that is not merged, without its builds", async () => {
    const r = repo(["mp2"], ["ccsd"]);
    for (const slug of ["mp2", "ccsd"]) writeFileSync(join(r.tree(slug), "note.txt"), "not committed\n");
    writeFileSync(join(r.tree("ccsd"), "run.prof"), "x");
    writeFileSync(join(r.tree("mp2"), "huge.bin"), Buffer.alloc(2 * 1024 * 1024));
    const it = finisher(r.dir, molq, async () => NONE);
    const { left, done } = await it.finish(ask([{ slug: "mp2", branch: "spur/mp2", merged: true }, { slug: "ccsd", branch: "spur/ccsd", stays: true }]));
    expect(await it.kept([{ slug: "mp2", branch: "spur/mp2" }, { slug: "ccsd", branch: "spur/ccsd" }])).toEqual([{ slug: "ccsd", why: `kept: branch spur/ccsd and worktree ${r.tree("ccsd")}` }]);
    expect(existsSync(r.tree("mp2"))).toBe(false);
    const patch = readFileSync(join(r.dir, ".tack/spur/evidence/x/mp2/leftover.patch"), "utf8");
    expect(patch).toContain("+not committed");
    expect(patch).not.toContain("huge.bin");
    expect(done.find((line) => line.startsWith("mp2: "))).toContain("huge.bin");
    expect(existsSync(join(r.tree("ccsd"), "note.txt"))).toBe(true);
    // Git ignores both; no build makes the second one again.
    expect(["build", "run.prof"].map((name) => existsSync(join(r.tree("ccsd"), name)))).toEqual([false, true]);
    expect(left).toEqual([]);
  });

  it("makes the worktree of an item under its own name, and finds it, its branch and its commits again", async () => {
    const r = repo([], ["ccsd"]);
    const it = finisher(r.dir, molq, async () => NONE);
    const home = join(r.dir, ".tack/spur/worktrees/app");
    const at = (slug: string) => join(home, slug);
    const next = await it.place(home, "next", "spur/next", "dev");
    expect(next).toBe(at("next"));
    expect(r.git("-C", next, "log", "-1", "--format=%s %D").trim()).toBe("init HEAD -> spur/next, dev");
    // Its worker looks at an older commit for a moment.
    r.git("-C", next, "checkout", "-q", "--detach");
    expect(await it.place(home, "next", "spur/next", "dev")).toBe(next);
    expect(await it.place(home, "ccsd", "spur/ccsd", "dev")).toBe(r.tree("ccsd"));
    r.git("worktree", "remove", "--force", r.tree("ccsd"));
    expect(existsSync(join(await it.place(home, "ccsd", "spur/ccsd", "dev"), "ccsd.txt"))).toBe(true);
    await expect(it.place(home, "../x", "spur/x", "dev")).rejects.toThrow("no name for a directory");
    // It has to wait and wrote nothing: nothing of it is left.
    await it.place(home, "waits", "spur/waits", "dev");
    await it.vacate(at("waits"), "spur/waits");
    expect([existsSync(at("waits")), r.branches().includes("spur/waits")]).toEqual([false, false]);
  });

  it("removes the worktree at the merge, and the branch and the work directories when the suites have passed", async () => {
    const r = repo(["mp2"]);
    const scratch = join(r.dir, ".tack/tmp/mp2");
    mkdirSync(scratch, { recursive: true });
    const it = finisher(r.dir, molq, async () => NONE);
    await it.finish(ask([{ slug: "mp2", worktree: r.tree("mp2"), proving: true }]));
    expect([existsSync(r.tree("mp2")), existsSync(scratch), r.branches()]).toEqual([false, true, ["dev", "spur/mp2"]]);
    await it.finish(ask([{ slug: "mp2", branch: "spur/mp2", merged: true }]));
    expect([existsSync(scratch), r.branches()]).toEqual([false, ["dev"]]);
  });

  it("never touches the main checkout, a branch the target lacks, or a kept branch, whatever an agent reported", async () => {
    const r = repo(["merge-queue"], ["mp2"]);
    const { left } = await finisher(r.dir, molq, async () => NONE).finish(ask([{ slug: "a", worktree: r.dir, branch: "dev", merged: true }, { slug: "mp2", branch: "spur/mp2", merged: true }, { slug: "q", branch: "spur/merge-queue", merged: true }]));
    expect(left).toEqual([{ slug: "mp2", why: "branch spur/mp2 stays: dev does not hold all of it" }]);
    expect(existsSync(join(r.dir, ".gitignore"))).toBe(true);
    expect(existsSync(r.tree("merge-queue"))).toBe(true);
    expect(r.branches()).toContain("spur/mp2");
  });

  it("cancels only the jobs of these items, by the name each was submitted under", async () => {
    const r = repo([]);
    const snapshots = [["1", "spur-mp2-cuda-verify"], ["2", "spur-mp2-grad-cuda-verify"], ["3", null], ["7", "mp2-build"]].map(([native_id, name]) => ({ name, ref: { native_id } }));
    const cancelled: string[] = [];
    const shell = async (command: string) => {
      if (command.includes("job cancel")) cancelled.push(/"native_id":"(\w+)"/.exec(command)![1]!);
      // Other projects' jobs have names of their own: only this one's are asked for.
      else expect(command).toContain(`job list lavas --project-root '${join(r.dir, ".tack")}' `);
      return JSON.stringify({ result: { snapshots } });
    };
    await finisher(r.dir, molq, shell).finish(ask([{ slug: "mp2" }], { others: ["mp2-grad"], clusters: ["lavas"] }));
    expect(cancelled).toEqual(["1", "7"]);
    expect(ownerOf("spur-mp2-grad-cuda", ["mp2", "mp2-grad"])).toBe("mp2-grad");
  });

  it("removes only directories of named items, by one molq job on the build machine", async () => {
    const r = repo([]);
    for (const slug of ["mp2", "ccsd"]) mkdirSync(join(r.dir, ".tack", "tmp", slug), { recursive: true });
    const jobs: string[] = [];
    let machine: { state: string } | null = null;
    const it = finisher(r.dir, molq, async (command) => {
      if (command.includes(" cluster get ")) return JSON.stringify({ result: { machine } });
      if (command.includes(" job submit ")) jobs.push(command);
      return NONE;
    });
    await it.finish(ask([{ slug: "mp2" }, { slug: ".." }, { slug: "a b" }, { slug: "$(x)" }], { clusters: ["testbox"] }));
    expect([existsSync(join(r.dir, ".tack/tmp/mp2")), existsSync(join(r.dir, ".tack/tmp/ccsd"))]).toEqual([false, true]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toContain(`molq job submit testbox --project-root '${join(r.dir, ".tack")}'`);
    expect(jobs[0]).toContain(`bash -c '${remoteScript("/tmp/tack-work/unit-test-none", ["mp2"])}'`);
    // A closed machine has nothing left, and a job would open it again.
    machine = { state: "closed" };
    await it.finish(ask([{ slug: "mp2" }], { clusters: ["testbox"] }));
    expect(jobs).toHaveLength(1);
    machine = { state: "open" };
    await it.finish(ask([{ slug: "mp2" }], { clusters: ["testbox"] }));
    expect(jobs).toHaveLength(2);
  });

  it("has the build machine drop what nothing changed in for two days, and nothing younger", () => {
    const root = mkdtempSync(join(tmpdir(), "work-"));
    mkdirSync(join(root, "run", "young"), { recursive: true });
    mkdirSync(join(root, "run", "done"), { recursive: true });
    writeFileSync(join(root, "run", "young", "x"), "x");
    execFileSync("bash", ["-c", remoteScript("/tmp/tack-work/run", ["done"]).replaceAll("/tmp/tack-work", root)]);
    expect([existsSync(join(root, "run", "young", "x")), existsSync(join(root, "run", "done"))]).toEqual([true, false]);
  });

  it("has the build machine follow no link, into or out of the work directory", () => {
    const clear = (root: string) => execFileSync("bash", ["-c", remoteScript("/tmp/tack-work/run", ["done", "linked"]).replaceAll("/tmp/tack-work", root).replaceAll("-cmin -2880", "-cmin -0")]);
    const base = mkdtempSync(join(tmpdir(), "work-"));
    const root = join(base, "work");
    const kept = join(base, "kept");
    for (const dir of [join(root, "run", "done"), join(kept, "done"), join(kept, "old")]) mkdirSync(dir, { recursive: true });
    symlinkSync(kept, join(root, "run", "linked"));
    symlinkSync(kept, join(root, "other"));
    clear(root);
    expect([existsSync(join(root, "run", "done")), existsSync(join(kept, "done")), existsSync(join(kept, "old"))]).toEqual([false, true, true]);
    // The run's own directory is a link: nothing in it is touched.
    symlinkSync(kept, join(base, "alias"));
    mkdirSync(join(kept, "run", "done"), { recursive: true });
    clear(join(base, "alias"));
    expect(existsSync(join(kept, "run", "done"))).toBe(true);
  });

  it("builds in a directory of this checkout and target, under a name that Finish accepts", () => {
    const at = (target: string | undefined, name: string, key: string) => settingsOf({ target }, { name, key }).workRoot;
    expect(at("QE 7.6", "engine", "0a1b2c3d")).toBe("/tmp/tack-work/qe-7-6-0a1b2c3d");
    expect(at("QE 7.6", "engine", "ffffffff")).not.toBe(at("QE 7.6", "engine", "0a1b2c3d"));
    for (const root of [at("./src (all of it)", "x", "0a1b2c3d"), at("计算", "x", "0a1b2c3d"), at("x".repeat(400), "x", "0a1b2c3d"), at(undefined, ".my repo", "0a1b2c3d")]) expect(root).toMatch(/^\/tmp\/tack-work\/\w[\w.-]{0,80}$/);
  });

  it("clears profiles a run left in the checkout, and only names other new files", async () => {
    const r = repo([]);
    writeFileSync(join(r.dir, "mine.prof"), "before");
    const it = finisher(r.dir, molq, async () => NONE);
    const before = await it.untracked();
    writeFileSync(join(r.dir, "run.prof"), "x");
    writeFileSync(join(r.dir, "draft.md"), "x");
    expect(await it.sweep(before, ["*.prof", "*.sqlite (profiler exports)"])).toEqual({ removed: ["run.prof"], left: ["draft.md"] });
    expect([existsSync(join(r.dir, "mine.prof")), existsSync(join(r.dir, "run.prof")), existsSync(join(r.dir, "draft.md"))]).toEqual([true, false, true]);
  });
});

describe("what a run left in the checkout", () => {
  /** The first bytes of a core dump: ELF (type 4 at offset 16) and Mach-O (type 4 at offset 12). */
  const elf = (type: number) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(8), Buffer.from([type, 0]), Buffer.alloc(40)]);
  const macho = (type: number) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.alloc(8), Buffer.from([type, 0, 0, 0]), Buffer.alloc(16)]);

  it("goes by name only for files a profiler writes: no directory, no link, and a core only when it is a core dump", async () => {
    const r = repo([]);
    const it = finisher(r.dir, molq, async () => NONE);
    const before = await it.untracked();
    for (const dir of ["core", "lib/core.d", "data.prof", "pkg/__pycache__"]) {
      mkdirSync(join(r.dir, dir), { recursive: true });
      writeFileSync(join(r.dir, dir, "main.py"), "work");
    }
    writeFileSync(join(r.dir, "pkg", "a.py"), "x");
    r.git("add", "pkg/a.py");
    mkdirSync(join(r.dir, "dumps"));
    writeFileSync(join(r.dir, "dumps", "tracked"), "");
    r.git("add", "dumps/tracked");
    writeFileSync(join(r.dir, "dumps", "core"), elf(4));
    writeFileSync(join(r.dir, "dumps", "core.123"), macho(4));
    writeFileSync(join(r.dir, "dumps", "core.7"), elf(2));
    writeFileSync(join(r.dir, "dumps", "core.py"), "print()");
    writeFileSync(join(r.dir, "perf.data"), "x");
    symlinkSync(join(r.dir, "dumps"), join(r.dir, "link.prof"));
    const { removed, left } = await it.sweep(before, settingsOf().intermediates);
    expect(removed.sort()).toEqual(["dumps/core", "dumps/core.123", "perf.data", "pkg/__pycache__/"]);
    expect(left.sort()).toEqual(["core/", "data.prof/", "dumps/core.7", "dumps/core.py", "lib/", "link.prof"]);
    for (const path of ["core/main.py", "data.prof/main.py", "lib/core.d/main.py", "dumps/core.7", "dumps/core.py", "dumps/tracked"]) expect(existsSync(join(r.dir, path))).toBe(true);
  });

  it("is judged by patterns only: none of the defaults is a sentence", () => {
    for (const pattern of settingsOf().intermediates) expect(pattern).toMatch(/^[\w.*?-]+\/?$/);
    expect(settingsOf().intermediates.filter((pattern) => pattern.startsWith("core"))).toEqual([]);
  });
});

describe("the last stage in the loop", () => {
  const recorder = (left: (request: Finish) => { slug: string; why: string }[] = () => []) => {
    const asked: Finish[] = [];
    const it: Finisher = { ...NOTHING_LEFT, finish: async (request) => (asked.push(request), { done: [], left: left(request) }) };
    return { it, asked };
  };
  const args = { max_waves: 1, target_branch: "dev", backends: ["cpu"], compute: { enabled: false }, build_slots: { cluster: "testbox" } };

  it("runs for every item that ended, without an agent, and for the run's own worktrees at the end", async () => {
    const { it, asked } = recorder();
    const run = await runSpur(args, happy(), { finisher: it });
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.labels.some((label) => label.startsWith("cleanup"))).toBe(false);
    expect(asked[0]).toMatchObject({ root: "/tmp/tack-work/engine-0a1b2c3d", target: "dev", clusters: ["testbox"], items: [{ slug: "df-mp2", branch: "spur/df-mp2", worktree: "/w/df-mp2", merged: true }] });
    expect(asked[0]!.keep).toEqual(["dev", "spur/merge-queue", "spur/suite", "spur/green"]);
    expect(asked.at(-1)!.items.map(({ slug }) => slug)).toEqual(["merge-queue"]);
    const { prompt } = run.calls.find((c) => c.label.startsWith("impl-df-mp2"))!;
    expect(prompt).toContain("scratch go in /tmp/tack-work/engine-0a1b2c3d/<slug>/, where the next step finds them");
    expect(prompt).toContain("Commit no logs, timings, host paths or job ids.");
  });

  it("leaves nothing of a merged item in the repository, and worktree and branch of one that failed", async () => {
    const w = world({ a: { a: "1" }, b: { b: "1" } }, { "impl-b": (tree) => (w.git("worktree", "add", "-q", "-b", "spur/b", tree, "dev"), { status: "red", summary: "no", branch: "spur/b" }) });
    const real = finisher(w.dir, molq, async () => NONE);
    const run = await w.run({ max_item_attempts: 1, max_repair_rounds: 0, compute: { enabled: false } }, { finisher: { ...real, place: async (_, slug) => w.treeOf(slug) } });
    expect(run.value.landed).toEqual(["a"]);
    expect([existsSync(w.treeOf("a")), existsSync(w.treeOf("b"))]).toEqual([false, true]);
    expect(w.git("branch", "--format=%(refname:short)").split("\n").filter((name) => /\/[ab]$/.test(name))).toEqual(["spur/b"]);
    clearWorlds();
  });

  it("tries again what it could not remove, and says at the end what is still there", async () => {
    const { it, asked } = recorder(({ items }) => items.filter(({ slug }) => slug === "df-mp2").map(({ slug }) => ({ slug, why: "locked" })));
    const run = await runSpur(args, happy(), { finisher: it });
    expect(asked).toHaveLength(2);
    expect(asked[1]!.items.map(({ slug }) => slug)).toEqual(["df-mp2", "merge-queue"]);
    expect((run.value as unknown as { left_on_disk: unknown }).left_on_disk).toEqual([{ slug: "df-mp2", why: "locked" }]);
  });

  it("keeps the branch of a blocked item, and of one that goes on into the next run", async () => {
    const { it, asked } = recorder();
    await runSpur({ ...args, max_item_attempts: 1 }, happy({ "impl-": () => ({ status: "red", summary: "no", worktree_path: "/w/df-mp2", branch: "spur/df-mp2" }) }, [ITEM]), { finisher: it });
    expect(asked[0]!.items).toEqual([{ slug: "df-mp2", branch: "spur/df-mp2", worktree: "/w/df-mp2", merged: false, stays: true }]);
  });

  it("removes the run's own worktree with what was on trial there, and no directory that git does not know as a worktree", async () => {
    const r = repo([], ["merge-queue"]);
    writeFileSync(join(r.tree("merge-queue"), "scratch.txt"), "trial");
    const strange = join(r.dir, ".tack", "worktrees", "strange");
    mkdirSync(strange, { recursive: true });
    writeFileSync(join(strange, "work"), "x");
    const items = [{ slug: "merge-queue", branch: "spur/merge-queue", merged: true, ephemeral: true }, { slug: "strange", worktree: strange }];
    const { left } = await finisher(r.dir, molq, async () => NONE).finish(ask(items, { keep: ["dev"] }));
    expect(left).toEqual([]);
    expect(r.branches()).toEqual(["dev"]);
    expect(existsSync(r.tree("merge-queue"))).toBe(false);
    expect(existsSync(join(strange, "work"))).toBe(true);
    expect(existsSync(join(r.dir, ".tack/spur/evidence/x/merge-queue/leftover.patch"))).toBe(false);
  });

  it("still sweeps ephemeral scratch trees and checkout intermediates when a run is interrupted", async () => {
    let swept = 0;
    const asked: Finish[] = [];
    const it: Finisher = {
      ...NOTHING_LEFT,
      finish: async (request) => (asked.push(request), { done: [], left: [] }),
      sweep: async () => ((swept += 1), { removed: [], left: [] }),
    };
    const abort = new AbortController();
    const base = happy({
      "impl-": () => {
        abort.abort("stop");
        throw new Error("aborted");
      },
    });
    await expect(runSpur(args, base, { finisher: it, signal: abort.signal })).rejects.toBe("stop");
    expect(swept).toBe(1);
    expect(asked.at(-1)!.items.map(({ slug }) => slug)).toContain("merge-queue");
  });
});
