/** `tack-tidy`: what Tack leaves on disk is bounded, and nothing else is touched. */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { apply, run, tidy } from "../../packages/plugins/src/tidy.ts";

const DAY = 86_400_000;
const now = Date.now();

/** A file, and every directory up to `root`, last changed `days` ago. */
function put(root: string, path: string, days: number): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "x");
  const then = new Date(now - days * DAY);
  for (let at = file; at !== root; at = dirname(at)) utimesSync(at, then, then);
  return file;
}
const scene = () => {
  const root = mkdtempSync(join(tmpdir(), "tidy-"));
  const [home, project, tmp] = ["home", "project", "tmp"].map((name) => join(root, name)) as [string, string, string];
  for (const dir of [home, project, tmp]) mkdirSync(dir);
  return { home, project, tmp, work: [join(tmp, "tack-work")] };
};

describe("tack-tidy", () => {
  it("removes what is old by kind and leaves ledgers, young work and everything that is not Tack's", async () => {
    const { home, project, tmp, work } = scene();
    const jobs = ".tack/.molq/jobs";
    const gone = [
      put(project, `${jobs}/done/results.json`, 8),
      put(project, ".tack/spur/evidence/t/old/a.txt", 31), put(project, ".tack/tmp/old/x", 3), put(tmp, "tack-work/run/old/x", 3),
      put(tmp, "tack-molq-ab12CD/spec.json", 2), put(home, "spur/journals/old.jsonl", 8), put(home, "spur/load/gpu.jsonl", 8),
    ];
    const stay = [
      put(home, "spur/journals/.chief-" + "a".repeat(64), 8),
      put(project, `${jobs}/fresh/results.json`, 6), put(project, `${jobs}/running/stdout`, 4), put(project, ".tack/spur/ledgers/t.md", 400),
      put(project, ".tack/spur/evidence/t/new/a.txt", 1), put(project, "src/main.c", 400), put(tmp, "tack-work/run/new/x", 1),
      put(tmp, "tack-verify-build/x", 400), put(tmp, "somebody/x", 400), put(home, "compute.json", 400), put(home, "spur/journals/new.jsonl", 3),
    ];
    const dry = await tidy({ home, projects: [project], tmp, work, now, dryRun: true });
    for (const path of gone) expect(existsSync(path)).toBe(true);
    const done = await tidy({ home, projects: [project, join(project, "src")], tmp, work, now });
    expect(done.kept).toEqual([]);
    expect(done.removed.sort()).toEqual(dry.removed.sort());
    expect(done.removed).toHaveLength(gone.length);
    for (const path of gone) expect([path, existsSync(path)]).toEqual([path, false]);
    for (const path of stay) expect([path, existsSync(path)]).toEqual([path, true]);
  });

  it("drops the earlier gradings of a taskforge task 30 days after its delivery, never before", async () => {
    const { home, project, tmp, work } = scene();
    const task = (name: string, days: number, manifest: object) => {
      const at = `projects/taskforge/work/b/i/${name}`;
      const files = ["work/validation-archive/v1/revision-a/previous/x", "work/scales/v1/d/n.txt", "atif/v1/trajectories.zip", "atif/v1/index.json", "artifacts/q/v1/x"].map((file) => put(project, `${at}/${file}`, 400));
      const record = put(project, `${at}/inputs/input-manifest.json`, days);
      writeFileSync(record, JSON.stringify(manifest));
      utimesSync(record, new Date(now - days * DAY), new Date(now - days * DAY));
      return files;
    };
    const delivered = task("delivered", 31, { final_publication: { signal: "published" } });
    const stay = [...task("recent", 29, { final_freeze: { signal: "frozen" } }), ...task("open", 400, { status: "ready" }), ...delivered.slice(3)];
    const { removed, kept } = await tidy({ home, projects: [project], tmp, work, now });
    expect([removed.length, kept]).toEqual([3, []]);
    for (const path of delivered.slice(0, 3)) expect([path, existsSync(path)]).toEqual([path, false]);
    for (const path of stay) expect([path, existsSync(path)]).toEqual([path, true]);
  });

  it("makes one archive of an item's evidence once it is idle, and that goes after 30 days", async () => {
    const { home, project, tmp, work } = scene();
    for (const name of ["a.log", "b.log", "c.log"]) put(project, `.tack/spur/evidence/t/mp2/${name}`, 5);
    const dir = join(project, ".tack/spur/evidence/t");
    const { removed, packed } = await tidy({ home, projects: [project], tmp, work, now });
    expect([removed, packed]).toEqual([[], [join(dir, "mp2")]]);
    expect(readdirSync(dir)).toEqual(["mp2.tar.gz"]);
    expect(execFileSync("tar", ["-xOf", join(dir, "mp2.tar.gz"), "mp2/b.log"], { encoding: "utf8" })).toBe("x");
    expect((await tidy({ home, projects: [project], tmp, work, now: now + 24 * DAY })).removed).toEqual([]);
    expect((await tidy({ home, projects: [project], tmp, work, now: now + 26 * DAY })).removed).toEqual([join(dir, "mp2.tar.gz")]);
  });

  it("holds work directories under their limit: the longest idle go first, none in use", async () => {
    const { home, project, tmp, work } = scene();
    const dir = (name: string) => join(tmp, "tack-work", "run", name);
    for (const [name, days] of [["idle", 0.5], ["later", 0.25], ["busy", 0]] as const) put(tmp, `tack-work/run/${name}/x`, days);
    expect((await tidy({ home, projects: [project], tmp, work, now })).removed).toEqual([]);
    expect((await tidy({ home, projects: [project], tmp, work, now, workLimit: 0 })).removed.sort()).toEqual([dir("idle"), dir("later")]);
    expect(existsSync(dir("busy"))).toBe(true);
  });

  it("looks at every depth before it removes: a job or a build that writes deep down is in use", async () => {
    const { home, project, tmp, work } = scene();
    const live = [put(tmp, "tack-work/run/item/build/a/b/c/x.o", 9), put(project, ".tack/.molq/jobs/j/out/x/y/traj", 9), put(project, ".tack/tmp/t/a/b/c/d", 9)];
    for (const file of live) {
      const then = new Date(now - 9 * DAY);
      writeFileSync(file, "now");
      for (let at = dirname(file); at !== tmp && at !== project; at = dirname(at)) utimesSync(at, then, then);
    }
    expect((await tidy({ home, projects: [project], tmp, work, now, workLimit: 0 })).removed).toEqual([]);
    for (const path of live) expect(existsSync(path)).toBe(true);
  });

  it("never follows a link into somebody's files, at any level", async () => {
    const { home, project, tmp, work } = scene();
    const theirs = join(dirname(tmp), "victim");
    mkdirSync(theirs);
    const file = put(theirs, "docs/thesis.txt", 400);
    mkdirSync(join(tmp, "tack-work", "run"), { recursive: true });
    symlinkSync(theirs, join(tmp, "tack-work", "evil"));
    symlinkSync(theirs, join(tmp, "tack-work", "run", "evil"));
    const root = join(dirname(tmp), "linked");
    symlinkSync(theirs, root);
    await tidy({ home, projects: [project], tmp, work: [...work, root], now, workLimit: 0 });
    expect(existsSync(file)).toBe(true);
  });

  it("keeps the directory of a job that still waits in the ledger", async () => {
    const { home, project, tmp, work } = scene();
    const [waits, ended] = ["r-1", "r-2"].map((id) => dirname(put(project, `.tack/.molq/jobs/${id}/x`, 20))) as [string, string];
    put(home, "storages/compute.json", 0);
    writeFileSync(join(home, "storages/compute.json"), JSON.stringify({ tables: { jobs: { a: { state: "queued", ref: { run_id: "r-1" } }, b: { state: "completed", ref: { run_id: "r-2" } } } } }));
    expect((await tidy({ home, projects: [project], tmp, work, now })).removed).toEqual([ended]);
    expect(existsSync(waits)).toBe(true);
  });

  it("removes no job directory while the ledger cannot be read", async () => {
    const { home, project, tmp, work } = scene();
    const job = dirname(put(project, ".tack/.molq/jobs/r-1/x", 20));
    put(home, "storages/compute.json", 0); // "x" is no JSON
    const report = await tidy({ home, projects: [project], tmp, work, now });
    expect(report.removed).toEqual([]);
    expect(report.kept.map(({ path }) => path)).toEqual([join(home, "storages/compute.json")]);
    expect(existsSync(job)).toBe(true);
  });

  it("drops taskforge's closed records once their task is delivered or gone", async () => {
    const { home, project, tmp, work } = scene();
    const delivered = join(project, "delivered"), open = join(project, "open");
    put(project, "delivered/inputs/input-manifest.json", 1);
    writeFileSync(join(delivered, "inputs/input-manifest.json"), JSON.stringify({ final_freeze: {} }));
    mkdirSync(open);
    const record = (path: string, days: number, value: object) => {
      const file = put(home, `question/${path}.json`, days);
      writeFileSync(file, JSON.stringify(value));
      utimesSync(file, new Date(now - days * DAY), new Date(now - days * DAY));
      return file;
    };
    const gone = [record("jobs/a", 91, { handled: true, task: delivered }), record("notices/a", 91, { deliveredAt: "2026-01-01", task: join(project, "removed") })];
    const stay = [record("jobs/b", 89, { handled: true, task: delivered }), record("jobs/c", 400, { task: delivered }), record("jobs/d", 400, { handled: true, task: open }), record("notices/b", 400, { task: delivered }), record("batches", 400, { handled: true, task: delivered })];
    const bad = put(home, "question/jobs/bad.json", 400);
    expect((await tidy({ home, projects: [project], tmp, work, now })).removed.sort()).toEqual(gone.sort());
    for (const path of [...stay, bad]) expect([path, existsSync(path)]).toEqual([path, true]);
  });

  it("keeps a worktree with the only copy of something git does not protect, and a dry run says the same", async () => {
    const { home, project, tmp, work } = scene();
    const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git(project, "init", "-q");
    writeFileSync(join(project, ".gitignore"), "*.h5\nnode_modules/\n__pycache__/\n.tack/\n");
    git(project, "add", ".gitignore");
    git(project, "commit", "-q", "-m", "i");
    const tree = (name: string) => join(project, ".tack", "worktrees", name);
    git(project, "worktree", "add", "-q", "-b", "results", tree("results"));
    writeFileSync(join(tree("results"), "run.h5"), "data");
    git(project, "worktree", "add", "-q", "-b", "built", tree("built"));
    for (const dir of ["node_modules/a", "src/__pycache__"]) mkdirSync(join(tree("built"), dir), { recursive: true });
    for (const file of ["node_modules/a/x", "src/__pycache__/m.pyc"]) writeFileSync(join(tree("built"), file), "x");
    for (const name of ["lost", "held"]) git(project, "worktree", "add", "-q", "--detach", tree(name));
    git(tree("lost"), "commit", "-q", "--allow-empty", "-m", "only here");
    const at = { home, projects: [project], tmp, work, now: now + 8 * DAY };
    const dry = await tidy({ ...at, dryRun: true });
    const { removed, kept } = await tidy(at);
    expect(removed.sort()).toEqual([tree("built"), tree("held")].sort());
    expect(kept.map(({ path, reason }) => [path, reason]).sort()).toEqual([[tree("lost"), "its commits are on no branch"], [tree("results"), "it has files git ignores that no build makes again: run.h5"]]);
    expect([dry.removed.sort(), dry.kept.length]).toEqual([removed, 2]);
  });

  it("removes an idle worktree but not its branch, and none with uncommitted work", async () => {
    const { home, project, tmp, work } = scene();
    const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "i");
    const tree = (name: string) => join(project, ".tack", "worktrees", name);
    for (const name of ["idle", "dirty"]) git("worktree", "add", "-q", "-b", name, tree(name));
    writeFileSync(join(tree("dirty"), "work.txt"), "x");
    expect((await tidy({ home, projects: [project], tmp, work, now })).removed).toEqual([]);
    const { removed, kept } = await tidy({ home, projects: [project], tmp, work, now: now + 8 * DAY });
    expect(removed).toEqual([tree("idle")]);
    expect(kept.map(({ path }) => path)).toEqual([tree("dirty")]);
    expect(existsSync(join(tree("dirty"), "work.txt"))).toBe(true);
    expect(git("branch", "--list", "idle")).toContain("idle");
  });

  it("reclaims idle pipeline .molab/spur directories and unregistered orphan worktree directories", async () => {
    const { home, project, tmp, work } = scene();
    const oldPipe = dirname(put(project, ".molab/spur/run-old/task/request.json", 3));
    const oldPipeRun = dirname(oldPipe);
    const freshPipe = put(project, ".molab/spur/run-fresh/task/request.json", 1);
    const orphanEmpty = join(project, ".tack", "worktrees", "orphan-build");
    put(project, ".tack/worktrees/orphan-build/build/a.o", 9);
    const orphanUser = join(project, ".tack", "worktrees", "orphan-user");
    put(project, ".tack/worktrees/orphan-user/notes.txt", 9);

    const { removed, kept } = await tidy({ home, projects: [project], tmp, work, now });
    expect(removed.sort()).toEqual([oldPipeRun, orphanEmpty].sort());
    expect(existsSync(oldPipeRun)).toBe(false);
    expect(existsSync(freshPipe)).toBe(true);
    expect(existsSync(orphanEmpty)).toBe(false);
    expect(existsSync(orphanUser)).toBe(true);
    expect(kept).toEqual([{ path: orphanUser, reason: "not a git worktree and has files: notes.txt" }]);
  });

  it("runs only in a web host, and `tack tidy` shows what it would do", async () => {
    const asked: string[][] = [];
    apply({ inject: (names) => void asked.push(names) });
    expect(asked).toEqual([["webApp"]]);
    const { home, project } = scene();
    const old = put(project, ".tack/tmp/old/x", 3);
    let said = "";
    const ctx = { home, out: (text: string) => (said += text), err: () => {} };
    expect(await run(["--dry-run", project], ctx)).toBe(0);
    expect(said).toContain(`would remove ${dirname(old)}`);
    expect(existsSync(old)).toBe(true);
    expect(await run(["--force"], ctx)).toBe(2);
  });
});
