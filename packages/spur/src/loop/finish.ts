/**
 * The last stage of an item: what it left on disk goes, by code and not by
 * asking an agent. When an item has ended, `finish` cancels its compute jobs
 * and removes its worktree (with every build in it), its branch once the target
 * branch holds it, and its work directories here and on the machines its jobs ran on.
 *
 * Nothing unique is lost: a branch that is not merged stays, and what was never
 * committed is kept as `<evidence>/<slug>/leftover.patch`. What could not be
 * removed is returned, and the loop tries it again.
 */
import { exec, execFile } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { MolqClient } from "@tack/compute";
import { WORK_ROOT } from "@tack/devkit";

export interface Ended {
  slug: string;
  branch?: string | null;
  worktree?: string;
  /** The target branch has it: its own branch goes too. */
  merged?: boolean;
  /** It may go on later: a worktree with uncommitted work stays. */
  unfinished?: boolean;
  /** Ephemeral scratch branch/worktree owned by the loop (merge-queue, suite): safe to drop even with unmerged trial commits. */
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

export interface Finisher {
  finish(request: Finish): Promise<Finished>;
  /** Untracked and ignored paths of the checkout, to see at the end what the run added. */
  untracked(): Promise<Set<string>>;
  /** Removes new files since `before` whose name matches one of `patterns`, Python's caches and core dumps; returns the rest of what is new. */
  sweep(before: ReadonlySet<string>, patterns: readonly string[]): Promise<{ removed: string[]; left: string[] }>;
  /** Which of these branches and worktrees are still there. */
  kept(items: readonly Pick<Ended, "slug" | "branch" | "worktree">[]): Promise<Finished["left"]>;
}

export type Shell = (command: string) => Promise<string>;

const SMALL = 1024 * 1024;
const plain = (name: string) => /^\w[\w.-]*$/.test(name);
const first = (error: unknown) => String((error as { stderr?: string }).stderr || (error as Error).message || error).trim().split("\n")[0]!;
const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);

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
  return stat !== undefined && stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
}

/** Directories that a program writes and writes again: the only ones that go by their name. */
const REMADE = new Set(["__pycache__"]);

/** Whether this file is what a crashed program left, by its content: many a source file is called core. */
function isCoreDump(path: string): boolean {
  if (!/^core(\.\d+)?$/.test(basename(path))) return false;
  const head = Buffer.alloc(20);
  try {
    const file = openSync(path, "r");
    try {
      if (readSync(file, head, 0, head.length, 0) < head.length) return false;
    } finally {
      closeSync(file);
    }
  } catch {
    // Nobody can say what it is: it stays, and is named as left.
    return false;
  }
  const magic = head.readUInt32BE(0);
  // ELF: ET_CORE. Mach-O, of either word size and byte order: MH_CORE.
  if (magic === 0x7f454c46) return (head[5] === 2 ? head.readUInt16BE(16) : head.readUInt16LE(16)) === 4;
  if (magic === 0xcffaedfe || magic === 0xcefaedfe) return head.readUInt32LE(12) === 4;
  return (magic === 0xfeedfacf || magic === 0xfeedface) && head.readUInt32BE(12) === 4;
}

/** The slug a job belongs to: the longest one its name starts with. */
export function ownerOf(job: string, slugs: readonly string[]): string | undefined {
  const name = job.replace(/^(tack-)?spur-/, "");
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

  /** Keeps what a worktree holds and no commit does: changes to tracked files, and new files up to 1 MiB. Says where, and which files were larger. */
  async function saveLeftover(tree: string, slug: string, evidenceRoot: string): Promise<string | undefined> {
    const all = (await git(tree, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter((file) => file !== "");
    const fresh = all.filter((file) => lstatSync(join(tree, file)).size <= SMALL);
    const large = all.filter((file) => !fresh.includes(file));
    const lost = large.length > 0 ? `not kept, over 1 MiB: ${large.join(", ")}` : undefined;
    await git(tree, "add", "-u");
    for (let i = 0; i < fresh.length; i += 200) await git(tree, "add", "--", ...fresh.slice(i, i + 200));
    const patch = await git(tree, "diff", "--cached", "--binary", "HEAD");
    if (patch === "") return lost;
    const file = join(evidenceRoot.replace("<repo>", cwd), slug, "leftover.patch");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, patch);
    return `uncommitted work kept in ${file}${lost === undefined ? "" : `; ${lost}`}`;
  }

  async function removeTree(item: Ended, request: Finish, all: readonly Tree[], done: string[]): Promise<void> {
    const kept = new Set([real(cwd), real(all[0]?.path ?? cwd)]);
    let matched = false;
    for (const tree of all) {
      const its = (item.branch != null && tree.branch === item.branch) || (item.worktree !== undefined && real(tree.path) === real(item.worktree));
      if (!its || kept.has(real(tree.path)) || (tree.branch !== undefined && request.keep.includes(tree.branch))) continue;
      matched = true;
      if (tree.locked) throw new Error(`worktree ${tree.path} is locked`);
      if (!item.ephemeral && existsSync(tree.path) && (await git(tree.path, "status", "--porcelain")) !== "") {
        if (item.unfinished) throw new Error(`worktree ${tree.path} has uncommitted work and stays`);
        const saved = await saveLeftover(tree.path, item.slug, request.evidenceRoot);
        if (saved !== undefined) done.push(`${item.slug}: ${saved}`);
      }
      await git(cwd, "worktree", "remove", "--force", tree.path);
      done.push(`worktree ${tree.path}`);
    }
    // Unregistered orphan worktree directory left behind by a crashed `git worktree add` inside `.tack/worktrees/`.
    if (!matched && !item.unfinished) {
      const wtRoot = real(join(cwd, ".tack", "worktrees"));
      const candidates = new Set(
        [item.worktree, plain(item.slug) ? join(cwd, ".tack", "worktrees", item.slug) : undefined]
          .filter((p): p is string => p !== undefined && existsSync(p))
          .map(real),
      );
      for (const resolved of candidates) {
        if (kept.has(resolved) || !resolved.startsWith(`${wtRoot}/`) || all.some((tree) => real(tree.path) === resolved)) continue;
        await rm(resolved, { recursive: true, force: true });
        done.push(`orphan worktree ${resolved}`);
      }
    }
  }

  async function removeBranch({ branch, merged, ephemeral }: Ended, { target, keep }: Finish, done: string[]): Promise<void> {
    if (!merged || !branch || branch.startsWith("-") || branch === target || keep.includes(branch)) return;
    const known = await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
    if (!known) return;
    if (!ephemeral) {
      const inside = await git(cwd, "merge-base", "--is-ancestor", branch, target).then(() => true, () => false);
      if (!inside) throw new Error(`branch ${branch} stays: ${target} does not hold all of it`);
    }
    await git(cwd, "branch", "-D", branch);
    done.push(`branch ${branch}`);
  }

  async function cancelJobs({ items, others, clusters }: Finish, done: string[]): Promise<void> {
    const slugs = items.map(({ slug }) => slug);
    const project = `'${join(cwd, ".tack").replaceAll("'", "'\\''")}'`;
    for (const cluster of new Set(clusters.filter(plain))) {
      const { result } = JSON.parse(await shell(`${molq.command} job list ${cluster} --project-root ${project} --state running --state queued`)) as { result: { snapshots: { name?: string | null; ref: unknown }[] } };
      for (const job of result.snapshots) {
        const name = job.name ?? "";
        const owner = ownerOf(name, [...slugs, ...others]);
        if (owner === undefined || !slugs.includes(owner)) continue;
        await shell(`${molq.command} job cancel --ref '${JSON.stringify(job.ref).replaceAll("'", "'\\''")}'`);
        done.push(`job ${name}`);
      }
    }
  }

  async function removeWork({ items, root, evidenceRoot, clusters }: Finish): Promise<void> {
    const slugs = items.map(({ slug }) => slug).filter(plain);
    // Clean trunk logs (`merge-check.log`, `suite-*.log`, `check-*.log`) and >30-day expired evidence at end-of-run (covers headless runs without `tack-tidy`).
    if (items.some((one) => one.ephemeral === true)) {
      const tmpDir = join(cwd, ".tack", "tmp");
      if (existsSync(tmpDir)) {
        const logs = readdirSync(tmpDir).filter((name) => /^(?:merge-check|suite-\d+|check-.+)\.log$/.test(name));
        await Promise.all(logs.map((name) => rm(join(tmpDir, name), { force: true })));
      }
      const evDir = evidenceRoot.replace("<repo>", cwd);
      if (existsSync(evDir) && mine(evDir)) {
        const cutoff = Date.now() - 30 * 24 * 3_600_000;
        const latestMtime = (path: string): number => {
          const stat = lstatSync(path, { throwIfNoEntry: false });
          if (stat === undefined || stat.isSymbolicLink()) return Number.POSITIVE_INFINITY;
          let latest = stat.mtimeMs;
          if (stat.isDirectory() && latest < cutoff) {
            for (const child of readdirSync(path)) {
              latest = Math.max(latest, latestMtime(join(path, child)));
              if (latest >= cutoff) break;
            }
          }
          return latest;
        };
        const stale = readdirSync(evDir).filter((name) => latestMtime(join(evDir, name)) < cutoff);
        await Promise.all(stale.map((name) => rm(join(evDir, name), { recursive: true, force: true })));
      }
    }
    if (slugs.length === 0 || !root.startsWith(`${WORK_ROOT}/`) || !plain(root.slice(WORK_ROOT.length + 1))) return;
    const builds = mine(WORK_ROOT) && mine(root) ? slugs.map((slug) => join(root, slug)).filter(mine) : [];
    await Promise.all([...builds, ...slugs.map((slug) => join(cwd, ".tack", "tmp", slug))].map((path) => rm(path, { recursive: true, force: true })));
    try {
      rmdirSync(root);
    } catch {
      // Other items are still at work there.
    }
    const remoteSlugs = items.filter((one) => !one.ephemeral).map(({ slug }) => slug).filter(plain);
    if (remoteSlugs.length === 0) return;
    const project = `'${join(cwd, ".tack").replaceAll("'", "'\\''")}'`;
    for (const cluster of new Set(clusters.filter(plain))) {
      // A machine molq closed took its disk along, and a job would open it again.
      const { result } = JSON.parse(await shell(`${molq.command} cluster get ${cluster}`)) as { result: { machine?: { state: string } | null } };
      if (result.machine != null && result.machine.state !== "open") continue;
      await shell(`${molq.command} job submit ${cluster} --project-root ${project} --name spur-clear --cpus-per-task 1 --memory-bytes 1073741824 --time-limit-seconds 1800 -- bash -c '${remoteScript(root, remoteSlugs)}'`);
    }
  }

  const untracked = async () => {
    // "matching" names an ignored directory without walking it: .tack holds hundreds of thousands of files, and a run starts here.
    const out = await git(cwd, "status", "--porcelain", "--ignored=matching", "-z").catch(() => "");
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
      const known = await trees().catch((error: unknown) => {
        all(`worktrees could not be listed: ${first(error)}`);
        return undefined;
      });
      if (known !== undefined) {
        for (const item of request.items) {
          try {
            await removeTree(item, request, known, done);
            await removeBranch(item, request, done);
          } catch (error) {
            left.push({ slug: item.slug, why: first(error) });
          }
        }
        if (known.length > 0) await git(cwd, "worktree", "prune").catch(() => undefined);
      }
      await removeWork(request).catch((error: unknown) => all(`its work directories: ${first(error)}`));
      return { done, left };
    },
    untracked,
    async kept(items) {
      const known = await trees().catch(() => []);
      const branches = new Set((await git(cwd, "for-each-ref", "--format=%(refname:short)", "refs/heads").catch(() => "")).split("\n"));
      return items.flatMap(({ slug, branch, worktree }) => {
        const tree = known.find((one) => (branch != null && one.branch === branch) || (worktree !== undefined && real(one.path) === real(worktree)));
        const there = [...(branch != null && branches.has(branch) ? [`branch ${branch}`] : []), ...(tree !== undefined && real(tree.path) !== real(cwd) ? [`worktree ${tree.path}`] : [])];
        return there.length > 0 ? [{ slug, why: `kept: ${there.join(" and ")}` }] : [];
      });
    },
    async sweep(before, patterns) {
      const known = patterns.filter((pattern) => /^[\w.*?/-]+$/.test(pattern)).map(glob);
      const fresh = [...(await untracked())].filter((path) => !before.has(path) && !isAbsolute(path) && !/^\.tack(\/|$)/.test(path));
      const top = fresh.length > 0 ? (await git(cwd, "rev-parse", "--show-toplevel")).trim() : cwd;
      const removed = fresh.filter((path) => {
        const [at, name] = [join(top, path), basename(path)];
        const stat = lstatSync(at, { throwIfNoEntry: false });
        if (stat?.isDirectory()) return REMADE.has(name);
        return stat?.isFile() === true && (known.some((pattern) => pattern.test(name)) || isCoreDump(at));
      });
      await Promise.all(removed.map((path) => rm(join(top, path), { recursive: true, force: true })));
      return { removed, left: fresh.filter((path) => !removed.includes(path)) };
    },
  };
}
