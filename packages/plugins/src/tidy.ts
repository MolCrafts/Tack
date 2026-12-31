/**
 * Keeps what Tack leaves on disk bounded. `tack-tidy` runs in `tack web` when
 * it starts and every six hours, over the projects DSH knows and Tack's home;
 * `tack tidy [--dry-run] [<project>...]` does the same by hand.
 *
 *   <project>/.tack/.molq/jobs/       7 days: what a job itself wrote in its
 *                                     directory (molq removes its own files);
 *                                     never a job the compute ledger has open
 *   <project>/.tack/worktrees/, .tack/spur/worktrees/<project>/  7 days idle, and only when nothing in it
 *                                     is held nowhere else: uncommitted or
 *                                     ignored files, commits of no branch
 *   <project>/.tack/spur/evidence/ one archive per item after 2 idle days,
 *                                     removed after 30
 *   <project>/.tack/spur/backlog.git  kept: one small repository with who has
 *                                     which item of a shared backlog, which
 *                                     every run brings up to date
 *   <project>/.tack/spur/areas/       kept: one brief per area, of at most
 *                                     five parts of 2,000 characters
 *   <project>/.tack/tmp/, /tmp/tack-work/  2 days; tack-work 100 GiB in all,
 *                                     the longest idle go first
 *   <project>/projects/taskforge/work/<batch>/<item>/<task>/  30 days after the
 *                                     task's delivery: earlier gradings, scale
 *                                     inputs and trajectories.zip; an
 *                                     undelivered task keeps everything
 *   Tack's own temporary directories  1 day
 *   $TACK_HOME/spur/journals/, load/  7 days
 *   $TACK_HOME/question/jobs/, notices/  90 days, once the job is settled or
 *                                     the notice delivered and the task is
 *                                     delivered or gone
 *
 * Ages count from the last change at any depth, looked up right before a path
 * is removed; what cannot be read counts as in use. Ledgers and Tack's settings
 * are kept. The machine-wide directories are shared with other users: only real
 * directories of this user are looked into, never a symbolic link.
 */
import { execFile } from "node:child_process";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { lstat, readdir, rename, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { projectRoot, resolveTackHome, WORK_ROOT } from "@tack/devkit";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** What /tmp/tack-work may hold; more goes when it is idle for three hours. */
const WORK_LIMIT = 100 * 2 ** 30;
/** Directories Tack makes in the system's temporary directory and removes itself, unless it is killed. */
const OWN_TMP = /^(tack-(molq|patch|index)|molplot-chart)-\w+$/;
/** Ignored files of a worktree that a build or a tool makes again. Anything else ignored may be somebody's only copy. */
const REMADE = /^(node_modules|target|build([-_.].*)?|cmake-build-.*|_deps|dist|out|lib|bin|obj|coverage|CMakeFiles|CMakeCache\.txt|compile_commands\.json|__pycache__|\.?venv|\.(pytest|mypy|ruff|rslib|rspack)?_?cache|\.tox|\.turbo|\.next|\.eggs|.*\.egg-info|.*\.(pyc|o|a|so|dylib|mod|tsbuildinfo)|\.DS_Store)$/;

export interface TidyRequest {
  home: string;
  projects: readonly string[];
  /** The system's temporary directory. */
  tmp: string;
  /** The work roots: `<root>/<work>/<item>/`. */
  work: readonly string[];
  now?: number;
  dryRun?: boolean;
  /** Bytes one work root may hold. */
  workLimit?: number;
}

export interface TidyReport {
  removed: string[];
  /** Evidence directories that became one archive each. */
  packed: string[];
  /** What is due but stays, and why. */
  kept: { path: string; reason: string }[];
}

const entries = (dir: string): Dirent[] => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Lookups at the same time in one directory. */
const WIDTH = 32;

/** When anything at or below `path` last changed. Stops at the first change after `enough`; never for what cannot be read, so it stays. */
export async function lastChange(path: string, enough = Number.POSITIVE_INFINITY): Promise<number> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.mtimeMs > enough) return stat.mtimeMs;
    const names = await readdir(path);
    let last = stat.mtimeMs;
    for (let i = 0; i < names.length && last <= enough; i += WIDTH) {
      last = Math.max(last, ...(await Promise.all(names.slice(i, i + WIDTH).map((name) => lastChange(join(path, name), enough)))));
    }
    return last;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const idle = async (path: string, before: number): Promise<boolean> => (await lastChange(path, before)) < before;

/** A path that goes when nothing in it changed since `before`. */
interface Due {
  path: string;
  before: number;
}

const older = (dir: string, before: number, which: (name: string) => boolean = () => true): Due[] =>
  entries(dir).filter(({ name }) => which(name)).map(({ name }) => ({ path: join(dir, name), before }));

/** A directory itself, not a link to one, and this user's: in a shared temporary directory anybody can make the others. */
function ownDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid());
  } catch {
    return false;
  }
}

const ownDirectories = (dir: string): string[] => (ownDirectory(dir) ? entries(dir).map(({ name }) => join(dir, name)).filter(ownDirectory) : []);

/** When a taskforge task was delivered; undefined when that is not known. */
function deliveredAt(task: string): number | undefined {
  const manifest = join(task, "inputs", "input-manifest.json");
  try {
    const record = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, unknown>;
    return (record.final_publication ?? record.final_freeze) ? lstatSync(manifest).mtimeMs : undefined;
  } catch {
    return undefined; // no readable manifest: not known to be delivered
  }
}

/** Taskforge's records of settled jobs and delivered notices whose task is delivered or gone: nothing asks for them again. */
function closedRecords(home: string, before: number): Due[] {
  const closed = (path: string): boolean => {
    try {
      const { handled, deliveredAt: told, task } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      return (handled === true || typeof told === "string") && typeof task === "string" && (!existsSync(task) || deliveredAt(task) !== undefined);
    } catch {
      return false;
    }
  };
  return ["jobs", "notices"].flatMap((kind) => older(join(home, "question", kind), before, (name) => name.endsWith(".json"))).filter(({ path, before: limit }) => {
    try {
      return lstatSync(path).mtimeMs < limit && closed(path);
    } catch {
      return false;
    }
  });
}

/** The run directories of the jobs the compute ledger has open: one may wait in its queue for longer than any limit here. Undefined when the ledger cannot be read: any of them may be open. */
function openRuns(home: string): Set<string> | undefined {
  const open = new Set<string>();
  const ledger = join(home, "storages", "compute.json");
  if (!existsSync(ledger)) return open; // no job of Tack's plugins
  try {
    JSON.parse(readFileSync(ledger, "utf8"), (_key, value: unknown) => {
      const { ref, state } = (value ?? {}) as { ref?: { run_id?: unknown }; state?: unknown };
      if (typeof ref?.run_id === "string" && !["completed", "failed", "cancelled", "lost"].includes(String(state))) open.add(ref.run_id);
      return value;
    });
  } catch {
    return undefined;
  }
  return open;
}

/** What a delivered taskforge task no longer needs; until its delivery its lineage and its next grading use them. */
function deliveredLeftovers(project: string, before: number): string[] {
  const below = (dir: string): string[] => entries(dir).filter((entry) => entry.isDirectory()).map(({ name }) => join(dir, name));
  const tasks = below(join(project, "projects", "taskforge", "work")).flatMap(below).flatMap(below);
  return tasks.filter((task) => (deliveredAt(task) ?? Number.POSITIVE_INFINITY) < before).flatMap((task) => [
    ...["scales", "validation-archive"].map((name) => join(task, "work", name)),
    ...below(join(task, "atif")).map((version) => join(version, "trajectories.zip")),
  ]).filter((path) => existsSync(path));
}

/** Work directories idle for two days, and beyond `limit` bytes the longest idle ones nobody touched for three hours. */
async function dueWork(root: string, now: number, limit: number): Promise<Due[]> {
  const found: { path: string; at: number; bytes: number }[] = [];
  // One after the other: a build tree is large, and nobody waits for this.
  for (const path of ownDirectories(root).flatMap(ownDirectories)) found.push({ path, at: await lastChange(path), bytes: await sizeOf(path) });
  let left = found.reduce((sum, { bytes }) => sum + bytes, 0);
  return found
    .sort((a, b) => a.at - b.at)
    .filter(({ at, bytes }) => {
      const due = at < now - 2 * DAY || (left > limit && at < now - 3 * HOUR);
      if (due) left -= bytes;
      return due;
    })
    .map(({ path }) => ({ path, before: now - 3 * HOUR }));
}

const exec = promisify(execFile);

async function sizeOf(path: string): Promise<number> {
  const { stdout } = await exec("du", ["-sk", path], { maxBuffer: 2 ** 20 }).catch(() => ({ stdout: "0" }));
  return (Number.parseInt(stdout, 10) || 0) * 1024;
}

/** `<item>/` becomes `<item>.tar.gz`, as old as its last change; read a file of it with `tar -xOf`. */
async function pack(item: string): Promise<void> {
  const at = new Date(await lastChange(item));
  const part = `${item}.tar.gz.part`;
  await exec("tar", ["-czf", part, "-C", dirname(item), basename(item)]);
  await utimes(part, at, at);
  await rename(part, `${item}.tar.gz`);
  await rm(item, { recursive: true, force: true });
}

/** When work in a worktree last left a trace: its files, git's index and its log. */
async function worked(tree: string, enough: number): Promise<number> {
  let git: string;
  try {
    git = resolve(tree, readFileSync(join(tree, ".git"), "utf8").replace(/^gitdir:\s*/, "").trim());
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  const traces = [tree, join(git, "index"), join(git, "logs", "HEAD")].filter((path) => existsSync(path));
  return Math.max(...(await Promise.all(traces.map((path) => lastChange(path, enough)))));
}

/** What a worktree holds that nothing else does, or undefined: its branch stays, all else goes with it. */
async function onlyThere(tree: string): Promise<string | undefined> {
  const git = async (...args: string[]) => (await exec("git", ["-C", tree, ...args], { maxBuffer: 64 * 2 ** 20 })).stdout;
  const status = (await git("status", "--porcelain", "--ignored=matching", "-z")).split("\0").filter(Boolean);
  const ignored = status.filter((line) => line.startsWith("!! ")).map((line) => line.slice(3));
  if (ignored.length < status.length) return "it has uncommitted work";
  // Jobs started in a worktree leave their output in a `.tack` of its own, which ages like any other; an evidence directory is not that.
  const kept = ignored.find((path) => !path.replace(/\/$/, "").split("/").some((part) => REMADE.test(part)) && !(path === ".tack/" && !existsSync(join(tree, ".tack", "spur"))));
  if (kept !== undefined) return `it has files git ignores that no build makes again: ${kept}`;
  const branch = await git("symbolic-ref", "-q", "HEAD").catch(() => "");
  if (branch === "" && (await git("for-each-ref", "--count=1", "--contains", "HEAD")).trim() === "") return "its commits are on no branch";
  return undefined;
}

export async function tidy({ home, projects, tmp, work, now = Date.now(), dryRun = false, workLimit = WORK_LIMIT }: TidyRequest): Promise<TidyReport> {
  const report: TidyReport = { removed: [], packed: [], kept: [] };
  const due: Due[] = [
    ...older(tmp, now - DAY, (name) => OWN_TMP.test(name) && ownDirectory(join(tmp, name))),
    ...older(join(home, "spur", "journals"), now - 7 * DAY, (name) => !/^\.chief-[a-f0-9]{64}$/.test(name)),
    ...older(join(home, "spur", "load"), now - 7 * DAY, (name) => name.endsWith(".jsonl")),
    ...closedRecords(home, now - 90 * DAY),
  ];
  for (const root of new Set(work)) due.push(...(await dueWork(root, now, workLimit)));
  const open = openRuns(home);
  if (open === undefined) report.kept.push({ path: join(home, "storages", "compute.json"), reason: "unreadable, so no job directory is removed: any of them may be in use" });
  for (const project of new Set(projects.map(projectRoot))) {
    const root = join(project, ".tack");
    due.push(
      ...older(join(root, ".molq", "jobs"), now - 7 * DAY, (name) => open !== undefined && !open.has(name)),
      ...older(join(root, "tmp"), now - 2 * DAY),
      ...deliveredLeftovers(project, now - 30 * DAY).map((path) => ({ path, before: Number.POSITIVE_INFINITY })),
    );
    for (const target of entries(join(root, "spur", "evidence"))) {
      for (const { path: item } of older(join(root, "spur", "evidence", target.name), now)) {
        const at = await lastChange(item, now - 2 * DAY);
        if (at < now - 30 * DAY) due.push({ path: item, before: now - 30 * DAY });
        if (at < now - 30 * DAY || at >= now - 2 * DAY || !lstatSync(item).isDirectory()) continue;
        try {
          if (!dryRun) await pack(item);
          report.packed.push(item);
        } catch (error) {
          report.kept.push({ path: item, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    // Spur removes its own at the merge; these are what a run that was cut off left.
    const spurs = join(root, "spur", "worktrees");
    const trees = [join(root, "worktrees"), ...entries(spurs).map(({ name }) => join(spurs, name))].flatMap((dir) => entries(dir).map(({ name }) => join(dir, name)));
    for (const tree of trees) {
      if (!existsSync(join(tree, ".git"))) {
        if ((await lastChange(tree, now - 7 * DAY)) >= now - 7 * DAY) continue;
        const left = entries(tree).find((entry) => !REMADE.test(entry.name));
        if (left !== undefined) {
          report.kept.push({ path: tree, reason: `not a git worktree and has files: ${left.name}` });
          continue;
        }
        if (!dryRun) await rm(tree, { recursive: true, force: true });
        report.removed.push(tree);
        continue;
      }
      if ((await worked(tree, now - 7 * DAY)) >= now - 7 * DAY) continue;
      try {
        const reason = await onlyThere(tree);
        if (reason !== undefined) {
          report.kept.push({ path: tree, reason });
          continue;
        }
        // Without --force git refuses a worktree with changes, and never touches its branch.
        if (!dryRun) await exec("git", ["-C", project, "worktree", "remove", tree]);
        report.removed.push(tree);
      } catch (error) {
        report.kept.push({ path: tree, reason: String((error as { stderr?: string }).stderr || error).trim().split("\n")[0]! });
      }
    }
  }
  const queue = [...due];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const { path, before } = next;
        if (before !== Number.POSITIVE_INFINITY && !(await idle(path, before))) continue;
        try {
          if (!dryRun) await rm(path, { recursive: true, force: true });
          report.removed.push(path);
        } catch (error) {
          report.kept.push({ path, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }),
  );
  return report;
}

/** Where this machine's temporary files are. Builds were in the system's own temporary directory on machines where that is not /tmp. */
const machine = () => ({ tmp: tmpdir(), work: [WORK_ROOT, join(tmpdir(), basename(WORK_ROOT))] });

/** The projects DSH keeps in its workspace list, for a terminal without the host. */
function knownProjects(home: string): string[] {
  try {
    const paths = new Set<string>();
    JSON.parse(readFileSync(join(home, "storages", "workspace.json"), "utf8"), (key, value: unknown) => {
      if (key === "path" && typeof value === "string") paths.add(value);
      return value;
    });
    return [...paths];
  } catch {
    return [];
  }
}

export const name = "tack-tidy";

interface Services {
  get(name: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  logger?: { info(message: string): void; warn(message: string): void };
}

interface Context {
  // Only a web host stays up; a host-plane boot (no web app) loads this row quietly.
  inject(names: "webApp"[], callback: (ctx: Services) => void): unknown;
}

export function apply(root: Context): void {
  root.inject(["webApp"], (ctx) => {
    ctx.effect(() => {
      let busy = false;
      const pass = async () => {
        if (busy) return;
        busy = true;
        try {
          const home = resolveTackHome();
          const listed = (ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map(({ path }) => path) ?? knownProjects(home);
          const { removed, packed, kept } = await tidy({ home, projects: listed, ...machine() });
          if (removed.length + packed.length > 0) ctx.logger?.info(`tack-tidy: removed ${removed.length} old directories and files, packed ${packed.length}`);
          for (const { path, reason } of kept) ctx.logger?.warn(`tack-tidy: kept ${path}: ${reason}`);
        } catch (error) {
          ctx.logger?.warn(`tack-tidy: ${String(error)}`);
        } finally {
          busy = false;
        }
      };
      const first = setTimeout(() => void pass(), 60_000);
      const timer = setInterval(() => void pass(), 6 * HOUR);
      first.unref();
      timer.unref();
      return () => {
        clearTimeout(first);
        clearInterval(timer);
      };
    }, "tack-tidy: passes");
  });
}

/** `tack tidy [--dry-run] [<project>...]` */
export async function run(argv: string[], ctx: { home: string; out(text: string): void; err(text: string): void }): Promise<number> {
  const unknown = argv.find((arg) => arg.startsWith("-") && arg !== "--dry-run");
  if (unknown !== undefined) {
    const help = unknown === "--help" || unknown === "-h";
    (help ? ctx.out : ctx.err)(`Usage: tack tidy [--dry-run] [<project>...]\nRemove what Tack left on disk and nobody needs any more; \`tack web\` does it every six hours.\n`);
    return help ? 0 : 2;
  }
  const dryRun = argv.includes("--dry-run");
  const named = argv.filter((arg) => arg !== "--dry-run");
  const { removed, packed, kept } = await tidy({ home: ctx.home, projects: named.length > 0 ? named : [process.cwd(), ...knownProjects(ctx.home)], ...machine(), dryRun });
  for (const path of removed) ctx.out(`${dryRun ? "would remove" : "removed"} ${path}\n`);
  for (const path of packed) ctx.out(`${dryRun ? "would pack" : "packed"} ${path}\n`);
  for (const { path, reason } of kept) ctx.out(`kept ${path}: ${reason}\n`);
  ctx.out(`${removed.length} ${dryRun ? "to remove" : "removed"}, ${packed.length} ${dryRun ? "to pack" : "packed"}, ${kept.length} kept (${basename(ctx.home)} and ${named.length || "all known"} projects)\n`);
  return 0;
}
