/**
 * Keeps what Tack leaves on disk bounded. `tack-tidy` runs in `tack web` when
 * it starts and every six hours, over the projects DSH knows and Tack's home;
 * `tack tidy [--dry-run] [<project>...]` does the same by hand.
 *
 *   <project>/.tack/.molq/jobs/       finished jobs: 3 days, and the newest 500
 *                                     jobs that never said they ended: 14 days
 *   <project>/.tack/worktrees/        7 days idle, and only when git finds
 *                                     nothing uncommitted (the branch stays)
 *   <project>/.tack/autodev/evidence/ 30 days
 *   <project>/.tack/tmp/, /tmp/tack-work/  2 days
 *   Tack's own temporary directories  1 day
 *   $TACK_HOME/autodev/journals/      30 days;  load/ 7 days
 *
 * Ages count from the last change. Ledgers and Tack's settings are kept.
 */
import { execFile } from "node:child_process";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { projectRoot } from "@tack/devkit";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Finished jobs a project keeps, however young. */
export const KEPT_JOBS = 500;
/** Directories Tack makes in the system's temporary directory and removes itself, unless it is killed. */
const OWN_TMP = /^(tack-(molq|patch|index)|molplot-chart)-\w+$/;
/** What molq writes beside a job's output when the job has ended: its shell scheduler, its Lavas plugin. */
const ENDED = ["exit", ".molq-lavas.json"];

export interface TidyRequest {
  home: string;
  projects: readonly string[];
  tmp?: string;
  now?: number;
  dryRun?: boolean;
}

export interface TidyReport {
  removed: string[];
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

/** When anything down to `depth` levels below `path` last changed; now for what cannot be read, so it stays. */
function changed(path: string, depth: number): number {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || depth === 0) return stat.mtimeMs;
    return Math.max(stat.mtimeMs, ...entries(path).map((entry) => changed(join(path, entry.name), depth - 1)));
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const older = (dir: string, before: number, depth: number, which: (name: string) => boolean = () => true): string[] =>
  entries(dir).filter(({ name }) => which(name)).map(({ name }) => join(dir, name)).filter((path) => changed(path, depth) < before);

function dueJobs(dir: string, now: number): string[] {
  const jobs = entries(dir).map(({ name }) => join(dir, name)).map((path) => ({ path, at: changed(path, 1), ended: ENDED.some((file) => existsSync(join(path, file))) }));
  const ended = jobs.filter((job) => job.ended).sort((a, b) => b.at - a.at);
  return [...ended.filter((job, i) => i >= KEPT_JOBS || job.at < now - 3 * DAY), ...jobs.filter((job) => !job.ended && job.at < now - 14 * DAY)].map(({ path }) => path);
}

/** When work in a worktree last left a trace: its files at the top, git's index and its log. */
function worked(tree: string): number {
  const link = join(tree, ".git");
  let git: string;
  try {
    git = resolve(tree, readFileSync(link, "utf8").replace(/^gitdir:\s*/, "").trim());
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(...[tree, join(git, "index"), join(git, "logs", "HEAD")].filter((path) => existsSync(path)).map((path) => changed(path, path === tree ? 1 : 0)));
}

export async function tidy({ home, projects, tmp = tmpdir(), now = Date.now(), dryRun = false }: TidyRequest): Promise<TidyReport> {
  const report: TidyReport = { removed: [], kept: [] };
  const due: string[] = [
    ...older(tmp, now - DAY, 1, (name) => OWN_TMP.test(name)),
    ...older(join(tmp, "tack-work"), now - 2 * DAY, 2),
    ...older(join(home, "autodev", "journals"), now - 30 * DAY, 0),
    ...older(join(home, "autodev", "load"), now - 7 * DAY, 0, (name) => name.endsWith(".jsonl")),
  ];
  for (const project of new Set(projects.map(projectRoot))) {
    const root = join(project, ".tack");
    due.push(...dueJobs(join(root, ".molq", "jobs"), now), ...older(join(root, "tmp"), now - 2 * DAY, 2));
    for (const target of entries(join(root, "autodev", "evidence"))) due.push(...older(join(root, "autodev", "evidence", target.name), now - 30 * DAY, 3));
    for (const { name } of entries(join(root, "worktrees"))) {
      const tree = join(root, "worktrees", name);
      if (worked(tree) >= now - 7 * DAY) continue;
      try {
        // Without --force git refuses a worktree with changes, and never touches its branch.
        if (!dryRun) await promisify(execFile)("git", ["-C", project, "worktree", "remove", tree]);
        report.removed.push(tree);
      } catch (error) {
        report.kept.push({ path: tree, reason: String((error as { stderr?: string }).stderr ?? error).trim().split("\n")[0]! });
      }
    }
  }
  const queue = [...due];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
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

const tackHome = () => process.env.DSH_HOME?.trim() || process.env.TACK_HOME?.trim() || join(homedir(), ".tack");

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
          const home = tackHome();
          const listed = (ctx.get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map(({ path }) => path) ?? knownProjects(home);
          const { removed, kept } = await tidy({ home, projects: listed });
          if (removed.length > 0) ctx.logger?.info(`tack-tidy: removed ${removed.length} old directories and files`);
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
  const { removed, kept } = await tidy({ home: ctx.home, projects: named.length > 0 ? named : [process.cwd(), ...knownProjects(ctx.home)], dryRun });
  for (const path of removed) ctx.out(`${dryRun ? "would remove" : "removed"} ${path}\n`);
  for (const { path, reason } of kept) ctx.out(`kept ${path}: ${reason}\n`);
  ctx.out(`${removed.length} ${dryRun ? "to remove" : "removed"}, ${kept.length} kept (${basename(ctx.home)} and ${named.length || "all known"} projects)\n`);
  return 0;
}
