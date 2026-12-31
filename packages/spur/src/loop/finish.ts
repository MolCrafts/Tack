/**
 * The last stage of an item: what it left on disk goes, by code and not by
 * asking an agent. When an item has ended, `finish` cancels its compute jobs
 * and frees its worktree, removes its branch once the target branch holds it, and
 * its work directories here and on the machines its jobs ran on.
 *
 * Worktrees are places that items take by turns: compilers know a source file by its
 * path, so whoever comes next builds only what differs. They go when the disk gets full.
 *
 * Nothing unique is lost: a branch that is not merged stays, and what was never
 * committed is kept as `<evidence>/<slug>/leftover.patch`. What could not be
 * removed is returned, and the loop tries it again. Logs and evidence go by age (`tack tidy`).
 */
import { exec } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { MolqClient } from "@tack/compute";
import { WORK_ROOT } from "@tack/devkit";
import { firstLine } from "./calls.js";
import { FREE, git, must, type Tree, worktrees } from "./git.js";

export interface Ended {
  slug: string;
  branch?: string | null;
  worktree?: string;
  /** The target branch has it: its own branch goes too. */
  merged?: boolean;
  /** It may go on later: a worktree with uncommitted work stays. */
  unfinished?: boolean;
  /** One of the run's own worktrees (merge-queue, suite): what is on trial there may go unmerged. */
  ephemeral?: boolean;
}

export interface Finish {
  items: readonly Ended[];
  /** This checkout's directory for the target, <WORK_ROOT>/<target>-<key>: item <slug> builds in <slug>/ of it, here and on every machine that builds. */
  root: string;
  /** The branch the run merges into. */
  target: string;
  /** Slugs still at work: a job named spur-mp2-grad-cuda is not one of mp2. */
  others: readonly string[];
  /** Branches that stay whatever is named here. */
  keep: readonly string[];
  evidenceRoot: string;
  /** Where the items' jobs ran, and left their work directories. */
  clusters: readonly string[];
}

export interface Finished {
  /** What was removed, for the log. */
  done: string[];
  left: { slug: string; why: string }[];
}

export type Finisher = ReturnType<typeof finisher>;

const SMALL = 1024 * 1024;
/** An agent chose the slug: only a plain name goes into a path or a command. */
const plain = (name: string) => /^\w[\w.-]*$/.test(name);
const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
const files = (listed: string) => listed.split("\0").filter(Boolean);

/**
 * What such a machine runs: these items' directories go, and any that nothing changed in for two days. Only real directories
 * of this user, each reached through real directories of this user: a link is neither followed nor removed.
 */
export const remoteScript = (root: string, slugs: readonly string[]): string =>
  `mine() { [ -d "$1" ] && [ ! -L "$1" ] && [ -O "$1" ]; }; mine ${WORK_ROOT} || exit 0; ` +
  `if mine ${root}; then for d in ${slugs.map((slug) => `${root}/${slug}`).join(" ")}; do mine "$d" && rm -rf -- "$d"; done; fi; ` +
  `for r in ${WORK_ROOT}/*; do mine "$r" || continue; for d in "$r"/*; do mine "$d" && [ -z "$(find "$d" -cmin -2880 -print -quit)" ] && rm -rf -- "$d"; done; rmdir "$r" 2>/dev/null; done; true`;

/** A real directory of this user, not a link to one. */
function mine(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && stat.isDirectory() && stat.uid === process.getuid?.();
}

/** Whether this file is what a crashed program left, by its content: many a source file is called core. */
function isCoreDump(path: string): boolean {
  if (!/^core(\.\d+)?$/.test(basename(path))) return false;
  const head = Buffer.alloc(20);
  const file = openSync(path, "r");
  readSync(file, head);
  closeSync(file);
  // ELF of type ET_CORE, or Mach-O of type MH_CORE.
  return (head.readUInt32BE(0) === 0x7f454c46 && head.readUInt16LE(16) === 4) || (head.readUInt32LE(0) === 0xfeedfacf && head.readUInt32LE(12) === 4);
}

/** The slug a job belongs to: the longest one its name starts with. */
export function ownerOf(job: string, slugs: readonly string[]): string | undefined {
  const name = job.replace(/^spur-/, "");
  return [...slugs].sort((a, b) => b.length - a.length).find((slug) => name === slug || name.startsWith(`${slug}-`));
}

const glob = (pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`);

export type Shell = (command: string) => Promise<string>;
const inShell: Shell = async (command) => (await promisify(exec)(command, { timeout: 60_000, maxBuffer: 16 * SMALL })).stdout;

export function finisher(cwd: string, { command: molq }: MolqClient, shell: Shell = inShell) {
  const tack = join(cwd, ".tack");
  const home = join(real(cwd), ".tack", "worktrees");
  const project = `--project-root ${quoted(tack)}`;
  const asked = async <T>(command: string): Promise<T> => (JSON.parse(await shell(`${molq} ${command}`)) as { result: T }).result;

  /** Keeps what a worktree holds and no commit does: changes to tracked files, and new files up to 1 MiB. Says where, and which files were larger. */
  async function saveLeftover(tree: string, slug: string, evidenceRoot: string): Promise<string> {
    const fresh = files(await must(tree, "ls-files", "--others", "--exclude-standard", "-z"));
    const large = fresh.filter((file) => lstatSync(join(tree, file)).size > SMALL);
    await must(tree, "add", "-A", "--", ".", ...large.map((file) => `:(exclude,literal)${file}`));
    const patch = await must(tree, "diff", "--cached", "--binary", "HEAD");
    const file = join(evidenceRoot.replace("<repo>", cwd), slug, "leftover.patch");
    if (patch !== "") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${patch}\n`);
    }
    return [...(patch === "" ? [] : [`uncommitted work kept in ${file}`]), ...(large.length > 0 ? [`not kept, over 1 MiB: ${large.join(", ")}`] : [])].join("; ");
  }

  const isIts = ({ branch, worktree }: Pick<Ended, "branch" | "worktree">) => (tree: Tree) =>
    real(tree.path) !== real(cwd) && ((branch != null && tree.branch === branch) || (worktree !== undefined && real(tree.path) === real(worktree)));

  async function removeTrees(item: Ended, { keep, evidenceRoot }: Finish, [, ...linked]: readonly Tree[], done: string[]): Promise<void> {
    for (const { path, branch, locked } of linked.filter(isIts(item))) {
      if (branch !== undefined && keep.includes(branch)) continue;
      if (locked) throw new Error(`worktree ${path} is locked`);
      if (!item.ephemeral && existsSync(path) && (await must(path, "status", "--porcelain")) !== "") {
        if (item.unfinished) throw new Error(`worktree ${path} has uncommitted work and stays`);
        done.push(`${item.slug}: ${await saveLeftover(path, item.slug, evidenceRoot)}`);
      }
      if (item.ephemeral || dirname(path) !== home || !existsSync(path)) await must(cwd, "worktree", "remove", "--force", path);
      else await release(path);
      done.push(`worktree ${path}`);
    }
  }

  const freeMark = (path: string) => must(path, "rev-parse", "--path-format=absolute", "--git-path", FREE);
  /** What git ignores stays: the builds. */
  async function release(path: string): Promise<void> {
    await must(path, "checkout", "--force", "--detach");
    await must(path, "clean", "-ffdq");
    writeFileSync(await freeMark(path), "");
  }
  /** The places no item has. */
  async function free(): Promise<string[]> {
    const here = (await worktrees(cwd)).filter(({ path, branch, locked }) => dirname(path) === home && branch === undefined && !locked && existsSync(path));
    const marks = await Promise.all(here.map(async ({ path }) => existsSync(await freeMark(path))));
    return here.filter((_, i) => marks[i]).map(({ path }) => path);
  }

  let taking: Promise<unknown> = Promise.resolve();
  /** One after another: two items never get the same place. */
  const inTurn = <T>(act: () => Promise<T>): Promise<T> => {
    const turn = taking.then(act);
    taking = turn.catch(() => undefined);
    return turn;
  };
  const placeOf = async (branch: string) => (await worktrees(cwd)).slice(1).find((tree) => tree.branch === branch && existsSync(tree.path))?.path;

  async function removeBranch({ branch, merged, ephemeral }: Ended, { target, keep }: Finish, done: string[]): Promise<void> {
    if (!merged || !branch || branch === target || keep.includes(branch)) return;
    const ref = `refs/heads/${branch}`;
    if ((await git(cwd, "rev-parse", "--verify", "--quiet", ref)).code !== 0) return;
    if (!ephemeral && (await git(cwd, "merge-base", "--is-ancestor", ref, target)).code !== 0) throw new Error(`branch ${branch} stays: ${target} does not hold all of it`);
    await must(cwd, "branch", "-D", "--", branch);
    done.push(`branch ${branch}`);
  }

  async function cancelJobs({ items, others, clusters }: Finish, done: string[]): Promise<void> {
    const slugs = items.map(({ slug }) => slug);
    for (const cluster of clusters) {
      const { snapshots } = await asked<{ snapshots: { name: string | null; ref: unknown }[] }>(`job list ${cluster} ${project} --state running --state queued`);
      for (const { name, ref } of snapshots) {
        const owner = ownerOf(name ?? "", [...slugs, ...others]);
        if (owner === undefined || !slugs.includes(owner)) continue;
        await shell(`${molq} job cancel --ref ${quoted(JSON.stringify(ref))}`);
        done.push(`job ${name}`);
      }
    }
  }

  async function removeWork({ items, root, clusters }: Finish): Promise<void> {
    const slugs = items.filter(({ slug, ephemeral }) => !ephemeral && plain(slug)).map(({ slug }) => slug);
    if (slugs.length === 0) return;
    const builds = mine(WORK_ROOT) && mine(root) ? slugs.map((slug) => join(root, slug)).filter(mine) : [];
    await Promise.all([...builds, ...slugs.map((slug) => join(tack, "tmp", slug))].map((path) => rm(path, { recursive: true, force: true })));
    try {
      rmdirSync(root);
    } catch {
      // Other items are still at work there.
    }
    for (const cluster of clusters) {
      // A machine molq closed took its disk along, and a job would open it again.
      const { machine } = await asked<{ machine?: { state: string } | null }>(`cluster get ${cluster}`);
      if (machine != null && machine.state !== "open") continue;
      await shell(`${molq} job submit ${cluster} ${project} --name spur-clear --cpus-per-task 1 --memory-bytes 1073741824 --time-limit-seconds 1800 -- bash -c '${remoteScript(root, slugs)}'`);
    }
  }

  /** Untracked and ignored paths of the checkout, to see at the end what the run added. */
  const untracked = async (): Promise<Set<string>> => {
    // "matching" names an ignored directory without walking it: .tack holds hundreds of thousands of files, and a run starts here.
    const { out } = await git(cwd, "status", "--porcelain", "--ignored=matching", "-z");
    return new Set(files(out).filter((line) => /^(\?\?|!!) /.test(line)).map((line) => line.slice(3)));
  };

  return {
    untracked,
    /** The worktree where a branch is worked on: the one that has it, else a free one, else a new one. A branch that does not exist yet begins at `base`. */
    place: (branch: string, base: string): Promise<string> =>
      inTurn(async () => {
        const its = await placeOf(branch);
        if (its !== undefined) return its;
        const begun = (await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)).code === 0;
        const [found] = await free();
        if (found !== undefined) {
          await rm(await freeMark(found));
          await must(found, "checkout", ...(begun ? [branch] : ["--no-track", "-b", branch, base]));
          return found;
        }
        await git(cwd, "worktree", "prune");
        let n = 1;
        while (existsSync(join(home, `place-${n}`))) n += 1;
        const path = join(home, `place-${n}`);
        await must(cwd, "worktree", "add", ...(begun ? [path, branch] : ["--no-track", "-b", branch, path, base]));
        return path;
      }),

    /** The item has to wait and has changed nothing yet: others get its place. */
    async vacate(branch: string): Promise<void> {
      const path = await placeOf(branch);
      if (path === undefined) return;
      await release(path);
      // Refused when there are commits on it after all: then it stays.
      await git(path, "branch", "-d", "--", branch);
    },

    /** Removes the free places and what was built for them in `root`. */
    shrink: (root: string): Promise<string[]> =>
      inTurn(async () => {
        const paths = await free();
        for (const path of paths) {
          await must(cwd, "worktree", "remove", "--force", path);
          await rm(join(root, basename(path)), { recursive: true, force: true });
        }
        return paths;
      }),

    async finish(request: Finish): Promise<Finished> {
      const { items } = request;
      const done: string[] = [];
      const left: Finished["left"] = [];
      /** molq may be away: then it is tried again with the next items. */
      const leave = (what: string) => (error: unknown) => void left.push(...items.map(({ slug }) => ({ slug, why: `${what}: ${firstLine(error)}` })));
      // First the jobs: they read the worktrees.
      await cancelJobs(request, done).catch(leave("its jobs were not looked up"));
      const known = await worktrees(cwd);
      for (const item of items) {
        try {
          await removeTrees(item, request, known, done);
          await removeBranch(item, request, done);
        } catch (error) {
          left.push({ slug: item.slug, why: firstLine(error) });
        }
      }
      await git(cwd, "worktree", "prune");
      await removeWork(request).catch(leave("its work directories"));
      return { done, left };
    },

    /** Which of these branches and worktrees are still there. */
    async kept(items: readonly Pick<Ended, "slug" | "branch" | "worktree">[]): Promise<Finished["left"]> {
      const known = await worktrees(cwd);
      const branches = (await git(cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads")).out.split("\n");
      return items.flatMap((item) => {
        const tree = known.find(isIts(item));
        const there = [...(item.branch != null && branches.includes(item.branch) ? [`branch ${item.branch}`] : []), ...(tree !== undefined ? [`worktree ${tree.path}`] : [])];
        return there.length > 0 ? [{ slug: item.slug, why: `kept: ${there.join(" and ")}` }] : [];
      });
    },

    /** Removes new files since `before` whose name matches one of `patterns`, Python's caches and core dumps; returns the rest of what is new. */
    async sweep(before: ReadonlySet<string>, patterns: readonly string[]): Promise<{ removed: string[]; left: string[] }> {
      const known = patterns.map(glob);
      const fresh = [...(await untracked())].filter((path) => !before.has(path) && !path.startsWith(".tack/"));
      const removed = fresh.filter((path) => {
        // Somebody may be at work in the checkout: a file can be gone by now, or be another user's.
        const stat = lstatSync(join(cwd, path), { throwIfNoEntry: false });
        if (stat?.uid !== process.getuid!()) return false;
        if (stat.isDirectory()) return basename(path) === "__pycache__";
        return stat.isFile() && (known.some((pattern) => pattern.test(basename(path))) || isCoreDump(join(cwd, path)));
      });
      await Promise.all(removed.map((path) => rm(join(cwd, path), { recursive: true, force: true })));
      return { removed, left: fresh.filter((path) => !removed.includes(path)) };
    },
  };
}
