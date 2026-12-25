/** `tack-tidy`: what Tack leaves on disk is bounded, and nothing else is touched. */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { apply, KEPT_JOBS, run, tidy } from "../../packages/plugins/src/tidy.ts";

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
  return { home, project, tmp };
};

describe("tack-tidy", () => {
  it("removes what is old by kind and leaves ledgers, young work and everything that is not Tack's", async () => {
    const { home, project, tmp } = scene();
    const jobs = ".tack/.molq/jobs";
    const gone = [
      put(project, `${jobs}/done/exit`, 4), put(project, `${jobs}/plugin/.molq-any.json`, 4), put(project, `${jobs}/silent/stdout`, 15),
      put(project, ".tack/autodev/evidence/t/old/a.txt", 31), put(project, ".tack/tmp/old/x", 3), put(tmp, "tack-work/run/old/x", 3),
      put(tmp, "tack-molq-ab12CD/spec.json", 2), put(home, "autodev/journals/old.jsonl", 31), put(home, "autodev/load/gpu.jsonl", 8),
    ];
    const stay = [
      put(project, `${jobs}/fresh/exit`, 2), put(project, `${jobs}/running/stdout`, 4), put(project, `${jobs}/started/.molq-any-submit.json`, 4), put(project, ".tack/autodev/ledgers/t.md", 400),
      put(project, ".tack/autodev/evidence/t/new/a.txt", 1), put(project, "src/main.c", 400), put(tmp, "tack-work/run/new/x", 1),
      put(tmp, "tack-verify-build/x", 400), put(tmp, "somebody/x", 400), put(home, "compute.json", 400), put(home, "autodev/journals/new.jsonl", 3),
    ];
    const dry = await tidy({ home, projects: [project], tmp, now, dryRun: true });
    for (const path of gone) expect(existsSync(path)).toBe(true);
    const done = await tidy({ home, projects: [project, join(project, "src")], tmp, now });
    expect(done.kept).toEqual([]);
    expect(done.removed.sort()).toEqual(dry.removed.sort());
    expect(done.removed).toHaveLength(gone.length);
    for (const path of gone) expect([path, existsSync(path)]).toEqual([path, false]);
    for (const path of stay) expect([path, existsSync(path)]).toEqual([path, true]);
  });

  it("keeps a bounded number of finished jobs, the newest ones", async () => {
    const { home, project, tmp } = scene();
    for (let i = 0; i < KEPT_JOBS + 5; i += 1) put(project, `.tack/.molq/jobs/j${i}/exit`, i / 1000);
    await tidy({ home, projects: [project], tmp, now });
    const left = readdirSync(join(project, ".tack/.molq/jobs"));
    expect(left).toHaveLength(KEPT_JOBS);
    expect(left).toContain("j0");
    expect(left).not.toContain(`j${KEPT_JOBS}`);
  });

  it("makes one archive of an item's evidence once it is idle, and that goes after 30 days", async () => {
    const { home, project, tmp } = scene();
    for (const name of ["a.log", "b.log", "c.log"]) put(project, `.tack/autodev/evidence/t/mp2/${name}`, 5);
    const dir = join(project, ".tack/autodev/evidence/t");
    const { removed, packed } = await tidy({ home, projects: [project], tmp, now });
    expect([removed, packed]).toEqual([[], [join(dir, "mp2")]]);
    expect(readdirSync(dir)).toEqual(["mp2.tar.gz"]);
    expect(execFileSync("tar", ["-xOf", join(dir, "mp2.tar.gz"), "mp2/b.log"], { encoding: "utf8" })).toBe("x");
    expect((await tidy({ home, projects: [project], tmp, now: now + 24 * DAY })).removed).toEqual([]);
    expect((await tidy({ home, projects: [project], tmp, now: now + 26 * DAY })).removed).toEqual([join(dir, "mp2.tar.gz")]);
  });

  it("holds work directories under their limit: the longest idle go first, none in use", async () => {
    const { home, project, tmp } = scene();
    const dir = (name: string) => join(tmp, "tack-work", "run", name);
    for (const [name, days] of [["idle", 0.5], ["later", 0.25], ["busy", 0]] as const) put(tmp, `tack-work/run/${name}/x`, days);
    expect((await tidy({ home, projects: [project], tmp, now })).removed).toEqual([]);
    expect((await tidy({ home, projects: [project], tmp, now, workLimit: 0 })).removed.sort()).toEqual([dir("idle"), dir("later")]);
    expect(existsSync(dir("busy"))).toBe(true);
  });

  it("removes an idle worktree but not its branch, and none with uncommitted work", async () => {
    const { home, project, tmp } = scene();
    const git = (...args: string[]) => execFileSync("git", ["-C", project, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "i");
    const tree = (name: string) => join(project, ".tack", "worktrees", name);
    for (const name of ["idle", "dirty"]) git("worktree", "add", "-q", "-b", name, tree(name));
    writeFileSync(join(tree("dirty"), "work.txt"), "x");
    expect((await tidy({ home, projects: [project], tmp, now })).removed).toEqual([]);
    const { removed, kept } = await tidy({ home, projects: [project], tmp, now: now + 8 * DAY });
    expect(removed).toEqual([tree("idle")]);
    expect(kept.map(({ path }) => path)).toEqual([tree("dirty")]);
    expect(existsSync(join(tree("dirty"), "work.txt"))).toBe(true);
    expect(git("branch", "--list", "idle")).toContain("idle");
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
