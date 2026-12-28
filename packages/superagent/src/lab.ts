/**
 * Where a repository's work goes, and its records in molab's workspace format
 * (`@tack/lab`), so molab's workbench shows the bot's tasks:
 *
 *     <workspace>/projects/superagent/
 *       work/<owner>__<name>/{mirror.git, <number>/}   mirror and task checkouts
 *       experiments/<owner>-<name>/runs/number=<n>/     one run per issue or pull request
 *         executions/eNN/                                 one attempt: status, journal, run.log
 *         knowledges/summary.md                           the latest attempt's summary
 *
 * The workspace is the one that holds the repository's checkouts already, else
 * the DSH workspace whose directory is a clone of the
 * repository (its git remote names it), else DSH's first workspace. Plugins
 * keep no root of their own.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { hideRecords, findWorkspaceRoot, openWorkspace, readDoc, type Execution, type Project, type Run, type TaskStatus, type TerminalStatus } from "@tack/lab";
import type { AttemptRecord, Task } from "./core/model.js";

const AUTHOR = { id: "tack-superagent", type: "software" as const, name: "Tack superagent" };

/** The `owner/name` repositories a directory's git remotes point at. */
export function gitRemotes(dir: string): string[] {
  let config: string;
  try {
    if (!statSync(join(dir, ".git")).isDirectory()) return [];
    config = readFileSync(join(dir, ".git", "config"), "utf8");
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const match of config.matchAll(/^\s*url\s*=\s*(\S+)\s*$/gm)) {
    const repo = /[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(match[1]!);
    if (repo !== null) found.push(`${repo[1]}/${repo[2]}`.toLowerCase());
  }
  return found;
}

/**
 * The workspace root a directory can carry: the molab workspace enclosing it,
 * else the directory itself unless it holds an `index.md` that is not a molab
 * record (never overwrite a project's own file).
 */
export function usableRoot(dir: string): string | undefined {
  const enclosing = findWorkspaceRoot(dir);
  if (enclosing !== undefined) return enclosing;
  if (!existsSync(dir)) return undefined;
  const index = readDoc(join(dir, "index.md"));
  if (index !== undefined && index.record.type === undefined) return undefined;
  return dir;
}

/**
 * The DSH workspace a repository's work goes to: the one that holds a task's
 * checkout (`held`), else the one cloned from it, else the first usable one.
 * DSH lists the workspace opened last first, and work under way stays where it is.
 */
export function repoWorkspace(repo: string, workspaces: readonly string[], held?: string): string | undefined {
  if (held !== undefined) {
    const holder = workspaces.map(usableRoot).find((root) => root !== undefined && held.startsWith(root + sep));
    if (holder !== undefined) return holder;
  }
  const wanted = repo.toLowerCase();
  const matched = workspaces.find((dir) => gitRemotes(dir).includes(wanted));
  if (matched !== undefined) {
    const root = usableRoot(matched);
    if (root !== undefined) return root;
  }
  for (const dir of workspaces) {
    const root = usableRoot(dir);
    if (root !== undefined) return root;
  }
  return undefined;
}

function project(root: string): Project {
  hideRecords(root);
  return openWorkspace(root).project("superagent", { description: "GitHub issues and pull requests worked by the coding agent" });
}

/** A repository's home directory in a workspace: `<project>/work/<owner>__<name>`. */
export function repoHome(root: string, repo: string): string {
  return join(project(root).dir, "work", repo.replace("/", "__"));
}

/** The run of one issue or pull request. */
export function taskRun(root: string, task: Pick<Task, "repo" | "number">): Run {
  return project(root).experiment(task.repo.replace("/", "-"), { description: `https://github.com/${task.repo}` }).run({ number: task.number });
}

/** One attempt's record, as the engine reports it. */
export interface AttemptLog {
  step(id: string, status: TaskStatus, reason?: string): void;
  log(text: string): void;
  end(outcome: NonNullable<AttemptRecord["outcome"]>, summary?: string, error?: string): void;
}

/** What the engine calls at each attempt; undefined when the repository has no workspace. */
export interface Recorder {
  begin(task: Task, attempt: AttemptRecord): AttemptLog | undefined;
}

const SEAL: Record<NonNullable<AttemptRecord["outcome"]>, TerminalStatus> = {
  ready: "succeeded",
  waiting: "succeeded",
  blocked: "failed",
  failed: "failed",
  stalled: "failed",
  interrupted: "interrupted",
};

/** Records each attempt as an execution of the task's run, in the repository's workspace. */
export class LabRecorder implements Recorder {
  constructor(private readonly root: (repo: string) => string | undefined) {}

  begin(task: Task, attempt: AttemptRecord): AttemptLog | undefined {
    const root = this.root(task.repo);
    if (root === undefined) return undefined;
    const run = taskRun(root, task);
    const previous = run.latest();
    if (previous !== undefined && !previous.sealed) previous.seal("interrupted", "the host stopped during the attempt");
    const execution: Execution = run.start({
      createdBy: AUTHOR,
      mode: previous === undefined ? "initial" : "resume",
      ...(previous !== undefined && { basedOn: previous.id }),
      workflowName: `${task.repo}#${task.number}`,
      executor: { plugin: "@tack/superagent", task: task.key, attempt: attempt.n, driver: attempt.driver, ...(task.url !== undefined && { url: task.url }) },
      tasks: [{ id: "checkout" }, { id: "worker" }, { id: "result" }],
    });
    const stop = execution.keepAlive();
    const guard = (work: () => void): void => {
      try {
        if (!execution.sealed) work();
      } catch {
        // a record that cannot be written never stops the attempt
      }
    };
    return {
      step: (id, status, reason) => guard(() => execution.task(id, { status, ...(reason !== undefined && { reason }) })),
      log: (text) => guard(() => execution.log(text)),
      end: (outcome, summary, error) => {
        guard(() => {
          const open = execution.journal().task_configs.filter((entry) => entry.status === "running" || entry.status === "pending");
          for (const entry of open) execution.task(String(entry.task_id), { status: entry.status === "running" && outcome !== "ready" && outcome !== "waiting" ? "failed" : "skipped" });
          if (summary !== undefined && summary !== "") {
            run.knowledge({ cls: "Note", name: "summary", slug: "summary", createdBy: AUTHOR.name, body: `# ${task.title || task.key}\n\nAttempt ${attempt.n} (${outcome}):\n\n${summary}\n`, links: [{ role: "derived_from", label: `attempt ${attempt.n}`, target: execution.ref }] });
          }
          execution.seal(SEAL[outcome], error ?? (outcome === "blocked" ? summary : undefined));
        });
        stop();
      },
    };
  }
}
