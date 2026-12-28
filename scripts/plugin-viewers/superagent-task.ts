// How a Superagent task reads in a viewer: shared by Superagent's monitor and the
// review card that Autodev embeds. Bundled by build.mjs.

/** What these helpers read of a task in Superagent's snapshot (`api/superagent`). */
export interface SuperagentTask {
  key: string;
  stage: string;
  number: number;
  origin?: string | undefined;
  waitingOn?: "ci" | "review" | "human" | undefined;
  nextRunAt?: number | undefined;
  base?: string | undefined;
  brokenSha?: string | undefined;
  branch?: string | undefined;
  title?: string | undefined;
  summary?: string | undefined;
  notes?: readonly { kind: string }[] | undefined;
}

const ESC = String.fromCharCode(27);
const ACTIVE = ["queued", "running", "waiting"];

export const stripAnsi = (text: string) =>
  String(text ?? "")
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*[A-Za-z]/, "")))
    .join("");
export const short = (sha?: string) => String(sha ?? "").slice(0, 7);
export const isActive = (task: SuperagentTask) => ACTIVE.includes(task.stage);

/** How the inbox names a task: a red branch by its commit, everything else by its number. */
export const refOf = (task: SuperagentTask) =>
  task.origin === "ci" && task.brokenSha ? `${task.base} · ${short(task.brokenSha)}` : `#${task.number}`;

export function stage(task: SuperagentTask, now: number) {
  if (task.stage === "waiting")
    return "Waiting · " + { ci: "CI", review: "review", human: "you" }[task.waitingOn ?? "human"];
  if (task.stage === "running") return task.origin === "review" ? "Reviewing" : "Working";
  if (task.stage === "queued" && task.nextRunAt && task.nextRunAt > now) return "Waiting · retry";
  return task.stage;
}

/** Identify Superagent tasks that are PR handoffs from Autodev (tack-labeled or autodev branch). */
export function isAutodevHandoff(task: SuperagentTask | null | undefined): boolean {
  if (!task) return false;
  if (task.notes?.some((n) => n.kind === "labeled")) return true;
  return Boolean(task.branch && /(?:^|\/)autodev\b/i.test(task.branch));
}

/** Match a live Superagent task to an Autodev item slug (by branch, title, or summary). */
export function matchSuperagentTask<T extends SuperagentTask>(tasks: readonly T[] | null | undefined, slug: string | null | undefined): T | null {
  if (!Array.isArray(tasks) || !slug) return null;
  const needle = slug.toLowerCase();
  return (
    tasks.find(
      (t) =>
        (t.branch && t.branch.toLowerCase().includes(needle)) ||
        (t.title && t.title.toLowerCase().includes(needle)) ||
        (t.summary && t.summary.toLowerCase().includes(needle)),
    ) ?? null
  );
}
