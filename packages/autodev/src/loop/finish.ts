/**
 * The last stage of an item: what it left on disk goes, by code and not by
 * asking an agent. When an item has ended, `finish` cancels its compute jobs
 * and removes its worktree (with every build in it), its branch once the target
 * branch holds it, and its work directories here and on the building machine.
 *
 * Nothing unique is lost: a branch that is not merged stays, and what was never
 * committed is kept as `<evidence>/<slug>/leftover.patch`. What could not be
 * removed is returned, and the loop tries it again.
 */
import { exec, execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import type { MolqClient } from "@tack/compute";

/** Every build directory and scratch file of item <slug> is in <WORK>/<run>/<slug>/, here and on the machine that builds. */
export const WORK = "/tmp/tack-work";

export interface Ended {
  slug: string;
  branch?: string | null;
  worktree?: string;
  /** The target branch has it: its own branch goes too. */
  merged?: boolean;
  /** It may go on later: a worktree with uncommitted work stays. */
  unfinished?: boolean;
}

export interface Finish {
  items: readonly Ended[];
  /** The run's directory: <WORK>/<run>. */
  root: string;
  /** The branch the run merges into. */
  target: string;
  /** Slugs still at work: a job named autodev-mp2-grad-cuda is not one of mp2. */
  others: readonly string[];
  /** Branches that stay whatever is named here. */
  keep: readonly string[];
  evidenceRoot: string;
  /** Where the items' jobs ran. */
  clusters: readonly string[];
  /** The one of them whose machine holds the same work directories. */
  buildCluster?: string;
}

export interface Finished {
  /** What was removed, for the log. */
  done: string[];
  left: { slug: string; why: string }[];
}

export interface Finisher {
  finish(request: Finish): Promise<Finished>;
  /** Untracked and ignored paths of the checkout, to see at the end what the run added. */
  untracked(): Promise<Set<string>>;
  /** Removes what is new since `before` and matches one of `patterns`; returns the rest of what is new. */
  sweep(before: ReadonlySet<string>, patterns: readonly string[]): Promise<{ removed: string[]; left: string[] }>;
}

export type Shell = (command: string) => Promise<string>;

const SMALL = 1024 * 1024;
const plain = (name: string) => /^\w[\w.-]*$/.test(name);
const first = (error: unknown) => String((error as { stderr?: string }).stderr || (error as Error).message || error).trim().split("\n")[0]!;
const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

/** What the building machine runs: these items' directories, and any that nothing changed in for two days. */
export const remoteScript = (root: string, slugs: readonly string[]): string =>
  `rm -rf -- ${slugs.map((slug) => `${root}/${slug}`).join(" ")}; for d in ${WORK}/*/*/; do [ -d "$d" ] && [ -z "$(find "$d" -cmin -2880 -print -quit)" ] && rm -rf -- "$d"; done; rmdir ${WORK}/*/ 2>/dev/null; true`;

/** The slug a job belongs to: the longest one its name starts with. */
export function ownerOf(job: string, slugs: readonly string[]): string | undefined {
  const name = job.replace(/^(tack-)?autodev-/, "");
  return [...slugs].sort((a, b) => b.length - a.length).find((slug) => name === slug || name.startsWith(`${slug}-`));
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/\/$/, "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);

interface Tree {
  path: string;
  branch?: string;
  locked: boolean;
}

export function finisher(cwd: string, molq: MolqClient, shell: Shell = (command) => new Promise((resolve, reject) => void exec(command, { timeout: 60_000, maxBuffer: 16 * SMALL }, (error, out) => (error ? reject(error) : resolve(out))))): Finisher {
  const git = (dir: string, ...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile("git", ["-C", dir, ...args], { timeout: 600_000, maxBuffer: 256 * SMALL }, (error, out, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(out)));
    });

  /** The repository's worktrees; the first is the main checkout. */
  async function trees(): Promise<Tree[]> {
    const out = await git(cwd, "worktree", "list", "--porcelain", "-z");
    return out
      .split("\0\0")
      .filter(Boolean)
      .map((entry) => {
        const lines = entry.split("\0");
        const of = (key: string) => lines.find((line) => line === key || line.startsWith(`${key} `))?.slice(key.length + 1);
        const branch = of("branch")?.replace(/^refs\/heads\//, "");
        return { path: of("worktree") ?? "", ...(branch !== undefined && { branch }), locked: of("locked") !== undefined };
      });
  }

  /** Keeps what a worktree holds and no commit does: changes to tracked files, and new files up to 1 MiB. */
  async function saveLeftover(tree: string, slug: string, evidenceRoot: string): Promise<string | undefined> {
    const fresh = (await git(tree, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter((file) => file !== "" && lstatSync(join(tree, file)).size <= SMALL);
    await git(tree, "add", "-u");
    for (let i = 0; i < fresh.length; i += 200) await git(tree, "add", "--", ...fresh.slice(i, i + 200));
    const patch = await git(tree, "diff", "--cached", "--binary", "HEAD");
    if (patch === "") return undefined;
    const file = join(evidenceRoot.replace("<repo>", cwd), slug, "leftover.patch");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, patch);
    return file;
  }

  async function removeTree(item: Ended, request: Finish, all: readonly Tree[], done: string[]): Promise<void> {
    const kept = new Set([real(cwd), real(all[0]?.path ?? cwd)]);
    for (const tree of all) {
      const its = (item.branch != null && tree.branch === item.branch) || (item.worktree !== undefined && real(tree.path) === real(item.worktree));
      if (!its || kept.has(real(tree.path)) || (tree.branch !== undefined && request.keep.includes(tree.branch))) continue;
      if (tree.locked) throw new Error(`worktree ${tree.path} is locked`);
      if (existsSync(tree.path) && (await git(tree.path, "status", "--porcelain")) !== "") {
        if (item.unfinished) throw new Error(`worktree ${tree.path} has uncommitted work and stays`);
        const saved = await saveLeftover(tree.path, item.slug, request.evidenceRoot);
        if (saved !== undefined) done.push(`${item.slug}: uncommitted work kept in ${saved}`);
      }
      await git(cwd, "worktree", "remove", "--force", tree.path);
      done.push(`worktree ${tree.path}`);
    }
  }

  async function removeBranch({ branch, merged }: Ended, { target, keep }: Finish, done: string[]): Promise<void> {
    if (!merged || !branch || branch.startsWith("-") || branch === target || keep.includes(branch)) return;
    const known = await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
    if (!known) return;
    const inside = await git(cwd, "merge-base", "--is-ancestor", branch, target).then(() => true, () => false);
    if (!inside) throw new Error(`branch ${branch} stays: ${target} does not hold all of it`);
    await git(cwd, "branch", "-D", branch);
    done.push(`branch ${branch}`);
  }

  /** The name a job was submitted under: a cluster that renames its jobs leaves the submission in the job's directory. */
  function nameOf(job: { name?: string | null; ref: { native_id?: string; project_root?: string | null } }): string {
    const name = job.name ?? "";
    const id = /^molq-([0-9a-f]+)$/.exec(name)?.[1];
    // A job of another project has its own names.
    if (id === undefined) return job.ref.project_root === join(cwd, ".tack") ? name : "";
    try {
      const { spec } = JSON.parse(readFileSync(join(cwd, ".tack", ".molq", "jobs", id, ".molq-lavas-submit.json"), "utf8")) as { spec: { scheduling?: { name?: string } } };
      return spec.scheduling?.name ?? "";
    } catch {
      return "";
    }
  }

  async function cancelJobs({ items, others, clusters }: Finish, done: string[]): Promise<void> {
    const slugs = items.map(({ slug }) => slug);
    for (const cluster of new Set(clusters.filter(plain))) {
      const { result } = JSON.parse(await shell(`${molq.command} job list ${cluster} --state running --state queued`)) as { result: { snapshots: { name?: string | null; ref: { native_id?: string; project_root?: string | null } }[] } };
      for (const job of result.snapshots) {
        const name = nameOf(job);
        const owner = ownerOf(name, [...slugs, ...others]);
        if (owner === undefined || !slugs.includes(owner)) continue;
        await shell(`${molq.command} job cancel --ref '${JSON.stringify(job.ref).replaceAll("'", "'\\''")}'`);
        done.push(`job ${name}`);
      }
    }
  }

  async function removeWork({ items, root, buildCluster }: Finish): Promise<void> {
    const mine = items.map(({ slug }) => slug).filter(plain);
    if (mine.length === 0 || !root.startsWith(`${WORK}/`) || !plain(root.slice(WORK.length + 1))) return;
    await Promise.all(mine.flatMap((slug) => [join(root, slug), join(cwd, ".tack", "tmp", slug)]).map((path) => rm(path, { recursive: true, force: true })));
    try {
      rmdirSync(root);
    } catch {
      // Other items are still at work there.
    }
    if (buildCluster === undefined || !plain(buildCluster)) return;
    const project = `'${join(cwd, ".tack").replaceAll("'", "'\\''")}'`;
    await shell(`${molq.command} job submit ${buildCluster} --project-root ${project} --name autodev-clear --cpus-per-task 1 --memory-bytes 1073741824 --time-limit-seconds 1800 -- bash -c '${remoteScript(root, mine)}'`);
  }

  const untracked = async () => {
    const out = await git(cwd, "status", "--porcelain", "--ignored", "-z").catch(() => "");
    return new Set(out.split("\0").filter((line) => line.startsWith("?? ") || line.startsWith("!! ")).map((line) => line.slice(3)));
  };

  return {
    async finish(request) {
      const done: string[] = [];
      const left: Finished["left"] = [];
      const all = (why: string) => left.push(...request.items.map(({ slug }) => ({ slug, why })));
      if (request.items.length === 0) return { done, left };
      // First the jobs: they read the worktrees.
      await cancelJobs(request, done).catch((error: unknown) => all(`its jobs were not looked up: ${first(error)}`));
      const known = await trees().catch(() => []);
      for (const item of request.items) {
        try {
          await removeTree(item, request, known, done);
          await removeBranch(item, request, done);
        } catch (error) {
          left.push({ slug: item.slug, why: first(error) });
        }
      }
      if (known.length > 0) await git(cwd, "worktree", "prune").catch(() => undefined);
      await removeWork(request).catch((error: unknown) => all(`its work directories: ${first(error)}`));
      return { done, left };
    },
    untracked,
    async sweep(before, patterns) {
      const known = patterns.filter((pattern) => /^[\w.*?/-]+$/.test(pattern)).map(glob);
      const fresh = [...(await untracked())].filter((path) => !before.has(path) && !isAbsolute(path) && !/^\.tack(\/|$)/.test(path));
      const removed = fresh.filter((path) => known.some((pattern) => pattern.test(path.replace(/\/$/, "").split("/").at(-1)!)));
      const top = removed.length > 0 ? (await git(cwd, "rev-parse", "--show-toplevel")).trim() : cwd;
      await Promise.all(removed.map((path) => rm(join(top, path), { recursive: true, force: true })));
      return { removed, left: fresh.filter((path) => !removed.includes(path)) };
    },
  };
}
