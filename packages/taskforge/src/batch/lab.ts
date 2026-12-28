/**
 * A batch item in molab's workspace format (`@tack/lab`), so the workbench
 * shows every question being made:
 *
 *     projects/taskforge/work/<batch>/<id>/<task_id>/   the flow's task directory, unchanged
 *     projects/taskforge/experiments/<batch>/runs/item=<id>/
 *       executions/eNN/                 one controller session's lifetime
 *         workflow.json                 the flow's stages and rounds as tasks
 *       knowledges/                     the design brief, the delivery report
 *     projects/taskforge/experiments/<batch>/assets/item-<id>--package-vN/
 *
 * The flow's own files stay the record of the flow; what is written here is
 * derived from them after every turn. The task directory sits in the
 * project's `work/`, molab's place for files agents write, because a run
 * directory holds only molab's own entries.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assetSlug, openWorkspace, type AgentRef, type Execution, type Run, type TaskStatus, type TerminalStatus } from "@tack/lab";
import { finalDelivery } from "../author/tools.js";
import { readJson } from "../shared/task.js";
import { roundDirs, roundResult, type RoundResult } from "../solve/index.js";

export const AUTHOR: AgentRef = { id: "tack-taskforge", type: "software", name: "Tack taskforge" };
const AUTHOR_NAME = "Tack taskforge";

/** The run of one batch item in the workspace at `root`. */
export function itemRun(root: string, batch: string, item: string): Run {
  return openWorkspace(root).project("taskforge", { description: "Research questions authored, blind-solved and graded as Harbor tasks" }).experiment(batch).run({ item });
}

/** Where an item's task directory goes (the Stage01 `artifact_root`): `<project>/work/<batch>/<item>`. */
export function itemWorkDir(run: Run, item: string): string {
  return join(run.experiment.project.dir, "work", basename(run.experiment.dir), item);
}

/** Start the attempt for a controller session; an attempt a previous process left open is sealed as interrupted first. */
export function startAttempt(run: Run, executor: Record<string, string>): Execution {
  const previous = run.latest();
  if (previous !== undefined && !previous.sealed) previous.seal("interrupted", "the batch runner stopped before the session settled");
  return run.start({
    createdBy: AUTHOR,
    mode: previous === undefined ? "initial" : "resume",
    ...(previous !== undefined && { basedOn: previous.id }),
    workflowName: "question flow",
    executor: { plugin: "@tack/taskforge", ...executor },
    tasks: [{ id: "stage01-intake" }, { id: "stage02-brief" }, { id: "stage03-author" }],
  });
}

/** Seal an attempt once (later calls do nothing). */
export function endAttempt(execution: Execution | undefined, status: TerminalStatus, error?: string): void {
  if (execution === undefined || execution.sealed) return;
  execution.seal(status, error);
}

function versions(task: string, qid: string): number[] {
  const root = join(task, "artifacts", qid);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .map((name) => /^v(\d+)$/.exec(name)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

/** Every status a round can have: a new one does not compile until it is placed here. */
const ROUND_STATUS: Record<RoundResult["status"], TaskStatus> = { pending_verifier: "running", running: "running", grading: "running", scored: "completed", claim: "completed", platform_failure: "failed", grading_failed: "failed" };

/** The flow's progress, read from its files, as ordered journal tasks. */
export function flowTasks(task: string): { id: string; type: string; status: TaskStatus; reason?: string }[] {
  const config = readJson<Record<string, unknown>>(join(task, "inputs", "question-config.json"));
  const manifest = readJson<Record<string, unknown>>(join(task, "inputs", "input-manifest.json"));
  const qid = typeof config?.question_id === "string" ? config.question_id : undefined;
  const done = (yes: boolean): TaskStatus => (yes ? "completed" : "pending");
  const tasks: { id: string; type: string; status: TaskStatus; reason?: string }[] = [
    { id: "stage01-intake", type: "stage", status: manifest?.status === "ready" ? "completed" : config !== undefined ? "running" : "pending" },
    { id: "stage02-brief", type: "stage", status: done(existsSync(join(task, "inputs", "brief", "QuestionDesignBrief.json"))) },
  ];
  const revisions = qid === undefined ? [] : versions(task, qid);
  tasks.push({ id: "stage03-author", type: "stage", status: done(revisions.length > 0) });
  for (const version of revisions) {
    for (const mode of ["oracle", "blind"] as const) {
      for (const dir of roundDirs(task, version, mode)) {
        const result = roundResult(dir);
        const name = dir.slice(dir.lastIndexOf("/") + 1);
        tasks.push({
          id: `v${version}-${mode}-${name}`,
          type: `stage04-${mode}`,
          status: result === undefined ? "running" : ROUND_STATUS[result.status],
          ...(result?.status === "claim" ? { reason: "impossibility claim" } : result?.reward !== undefined && { reason: `reward ${result.reward}` }),
        });
      }
    }
    if (existsSync(join(task, "artifacts", qid!, `v${version}`, "trace", "experience", "card.json"))) tasks.push({ id: `v${version}-experience`, type: "stage06", status: "completed" });
    if (revisions.includes(version + 1)) tasks.push({ id: `v${version + 1}-reconstruct`, type: "stage07", status: "completed" });
  }
  const delivery = finalDelivery(task);
  tasks.push({ id: "stage08-publish", type: "stage", status: done(delivery !== undefined), ...(delivery !== undefined && { reason: delivery.signal }) });
  // The first stage not yet reached is the one in progress.
  const next = tasks.find((item) => item.status === "pending");
  if (next !== undefined && tasks.every((item) => item.status !== "running")) next.status = "running";
  return tasks;
}

/** Bring the attempt's journal, the run's documents and the packages up to date with the task directory. */
export function syncItem(run: Run, execution: Execution | undefined, task: string): void {
  if (execution !== undefined && !execution.sealed) {
    for (const item of flowTasks(task)) execution.task(item.id, { status: item.status, type: item.type, ...(item.reason !== undefined && { reason: item.reason }) });
  }
  const config = readJson<Record<string, unknown>>(join(task, "inputs", "question-config.json"));
  const qid = typeof config?.question_id === "string" ? config.question_id : undefined;
  const brief = join(task, "inputs", "brief", "QuestionDesignBrief.md");
  if (existsSync(brief)) {
    // A note, not a Plan: Stage02 may write the brief again, and a molab Plan only grows.
    run.knowledge({ cls: "Note", name: "设计简报", slug: "design-brief", createdBy: AUTHOR_NAME, body: readFileSync(brief, "utf8"), links: [{ role: "derived_from", label: "item", target: run.ref }] });
  }
  if (qid === undefined || execution === undefined) return;
  const packages: { version: number; ref: string }[] = [];
  for (const version of versions(task, qid)) {
    const problems = join(task, "artifacts", qid, `v${version}`, "problems");
    if (!existsSync(problems)) continue;
    const title = `package v${version}`;
    const slot = join(run.experiment.dir, "assets", assetSlug(title, basename(run.dir)), "asset.json");
    const existing = readJson<{ id: string }>(slot);
    const asset = existing !== undefined ? { ref: `molab:asset/${existing.id}` } : execution.sealed ? undefined : execution.asset({ title, source: problems, createdBy: AUTHOR, task: version === 1 ? "stage03-author" : `v${version}-reconstruct` });
    if (asset !== undefined) packages.push({ version, ref: asset.ref });
  }
  const delivery = finalDelivery(task);
  if (delivery !== undefined && packages.length > 0) {
    const last = packages.at(-1)!;
    run.knowledge({
      cls: "Report",
      name: "交付",
      slug: "delivery",
      createdBy: AUTHOR_NAME,
      body: `# 交付\n\n题目 ${qid} 以 v${last.version} ${delivery.signal === "published" ? "发布" : "冻结"}。\n\n\`\`\`json\n${JSON.stringify(delivery.record, null, 2)}\n\`\`\`\n`,
      links: [{ role: "cites", label: `package v${last.version}`, target: last.ref }],
    });
  }
}
