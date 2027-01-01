/**
 * The worktrees of a run, made and removed by program and never by an agent:
 * <project>/.tack/hone/worktrees/<run>/<name>, each on the branch
 * hone/<run>/<name>. What a run keeps is its best branch, hone/<run>/best,
 * and the patch of every candidate in <project>/.tack/hone/runs/<run>/.
 */
import { existsSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { git, must, projectDir, projectRoot, worktrees } from "@tack/devkit";

/** An agent chose the name: only a plain one goes into a path or a branch. */
const plain = (name: string): boolean => /^[a-z0-9][a-z0-9-]{0,59}$/.test(name);

export const runKey = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Where the records of a run are, whether it still has them or not. */
export const recordsOf = (root: string, id: string): string => join(root, ".tack", "hone", "runs", runKey(id));

export class Trees {
  readonly root: string;
  readonly records: string;
  private readonly key: string;

  constructor(cwd: string, id: string) {
    this.root = projectRoot(cwd);
    this.key = runKey(id);
    this.records = projectDir(this.root, "hone", "runs", this.key);
  }

  get dir(): string {
    return join(this.root, ".tack", "hone", "worktrees", this.key);
  }
  get best(): string {
    return `hone/${this.key}/best`;
  }

  head = (at = "HEAD", dir = this.root): Promise<string> => must(dir, "rev-parse", "--verify", `${at}^{commit}`);

  /** A new worktree that begins at `base`. */
  async open(name: string, base: string): Promise<string> {
    if (!plain(name)) throw new Error(`${name} is no name for a worktree`);
    projectDir(this.root, "hone", "worktrees", this.key);
    const path = join(this.dir, name);
    await must(this.root, "worktree", "add", "--no-track", "-b", `hone/${this.key}/${name}`, path, base);
    return path;
  }

  /** A clean checkout of `commit`, with nothing an agent left beside it. */
  async checkout(name: string, commit: string): Promise<string> {
    projectDir(this.root, "hone", "worktrees", this.key);
    const path = join(this.dir, name);
    await must(this.root, "worktree", "add", "--detach", path, commit);
    return path;
  }

  /** What a worktree changed since `base`, for those who come after it, commits and uncommitted work alike. */
  async record(path: string, name: string, base: string): Promise<void> {
    await must(path, "add", "-A");
    const patch = await must(path, "diff", "--cached", "--binary", base);
    if (patch !== "") writeFileSync(join(this.records, `${name}.patch`), `${patch}\n`);
  }

  /** Removes a worktree with its builds and its branch. */
  async close(path: string): Promise<void> {
    const branch = (await worktrees(this.root)).find((tree) => tree.path === path)?.branch;
    await must(this.root, "worktree", "remove", "--force", path);
    if (branch?.startsWith(`hone/${this.key}/`) && branch !== this.best) await must(this.root, "branch", "-D", "--", branch);
  }

  /** An accepted version is built on later, when its own branch is gone. */
  hold = (version: string, commit: string): Promise<string> => must(this.root, "update-ref", `refs/hone/${this.key}/${version}`, commit);

  /** The best version so far has a branch of its own: nothing else holds its commits once the worktrees are gone. */
  keep = (commit: string): Promise<string> => must(this.root, "branch", "--no-track", "-f", "--", this.best, commit);

  /** Everything this run still has on disk goes, also after a cancel or a crash. Returns what could not be removed. */
  async clear(): Promise<string[]> {
    const left: string[] = [];
    for (const { path } of (await worktrees(this.root)).filter((tree) => tree.path.startsWith(`${this.dir}/`))) {
      await this.close(path).catch((error: unknown) => left.push(`${path}: ${error instanceof Error ? error.message : String(error)}`));
    }
    await git(this.root, "worktree", "prune");
    for (const branch of (await must(this.root, "for-each-ref", "--format=%(refname:short)", `refs/heads/hone/${this.key}/`)).split("\n").filter((one) => one && one !== this.best)) {
      if (!left.some((one) => one.includes(`/${branch.split("/").at(-1)}:`))) await must(this.root, "branch", "-D", "--", branch);
    }
    for (const ref of (await must(this.root, "for-each-ref", "--format=%(refname)", `refs/hone/${this.key}/`)).split("\n").filter(Boolean)) await must(this.root, "update-ref", "-d", ref);
    if (left.length === 0) await rm(this.dir, { recursive: true, force: true });
    const parent = join(this.root, ".tack", "hone", "worktrees");
    try {
      if (existsSync(parent)) rmdirSync(parent);
    } catch {
      // Another run is at work there.
    }
    return left;
  }
}
