// Shared progress semantics for viewer data. Bundled by build.mjs.
export const symbols = { partial: "loader", done: "check-circle", you: "human", failed: "failure" } as const;
type Tone = keyof typeof symbols;
type Step = { title: string; status: string };
export function state(tone: Tone | null = null, label = "", fraction: number | null = null, repeats = 0) {
  return { tone, label, fraction, icon: tone ? symbols[tone] : null, repeats: repeats > 1 ? repeats : 0 };
}
const settled = (tone: "done" | "failed" | "you", label: string) => state(tone, label, 1);
type DocumentState = {
  cls: string;
  status?: string | null;
  verdict?: string | null;
  items?: { open: number; done: number; blocked: number } | null;
};
export function documentState(doc: DocumentState, milestones: Pick<DocumentState, "status">[] = []) {
  const { cls, status, verdict, items } = doc;
  if (cls === "Milestone" && (status === "met" || status === "missed"))
    return settled(status === "met" ? "done" : "failed", status);
  if (cls === "Decision" && (status === "open" || status === "made"))
    return settled(status === "made" ? "done" : "you", status);
  if (cls === "Hypothesis" && verdict && ["supported", "refuted", "unsettled"].includes(verdict))
    return settled(verdict === "supported" ? "done" : verdict === "refuted" ? "failed" : "you", verdict);
  if (cls === "Todo" && items) {
    const { done, blocked, open } = items,
      total = done + blocked + open;
    if (total)
      return state(
        blocked ? "you" : done === total ? "done" : "partial",
        done + "/" + total + (blocked ? " · " + blocked + " blocked" : ""),
        done / total,
      );
  }
  if (["Goal", "Plan", "Roadmap"].includes(cls) && milestones.length) {
    const met = milestones.filter((m) => m.status === "met").length;
    return met === milestones.length
      ? settled("done", "all met")
      : state("partial", met + "/" + milestones.length, met / milestones.length);
  }
  return state();
}
export function taskState(status: string) {
  switch (status) {
    case "completed":
    case "succeeded":
    case "done":
    case "landed":
      return settled("done", status);
    case "error":
    case "lost":
    case "failed":
    case "blocked":
    case "interrupted":
    case "timeout":
    case "stalled":
      return settled("failed", status);
    case "needs-user":
      return state("you", "needs you");
    case "submitting":
    case "running":
    case "waiting-jobs":
    case "finalizing":
      return state("partial", status);
    default:
      return state(null, status);
  }
}
export function runState(status: string, tasks: { status: string }[]) {
  const n = tasks.length,
    k = tasks.filter((t) => t.status === "completed").length;
  const count = n ? k + "/" + n : "";
  if (status === "failed" || status === "interrupted") return settled("failed", ("failed " + count).trim());
  if (status !== "running") return taskState(status);
  return state("partial", count || "running", n ? k / n : null);
}
export function autodevState(status: string, steps: Step[], speed?: number) {
  const done = steps.filter((s) => s.status === "done").length;
  const step =
    steps.find((s) => s.status === "failed" || s.status === "running") ?? steps.find((s) => s.status === "pending");
  if (status === "landed") return settled("done", "landed" + (speed && speed > 0 ? " " + speed.toFixed(2) + "×" : ""));
  if (status === "blocked") return settled("failed", step ? "blocked at " + step.title : "blocked");
  if (status === "needs-user") return state("you", "waiting for you", done / steps.length);
  return status === "running"
    ? state("partial", (step?.title ?? status) + " " + done + "/" + steps.length, done / steps.length)
    : taskState(status);
}
export function superagentState(
  task: { origin?: string; stage: string; waitingOn?: string; attempts: number },
  steps: Step[],
) {
  const { stage, waitingOn } = task;
  const current = steps.find((s) => s.status === "failed") ?? steps.find((s) => s.status !== "completed");
  const n = steps.length,
    k = steps.filter((s) => s.status === "completed").length;
  const repeat = task.origin === "ci" ? task.attempts : 0;
  if (stage === "done") return state("done", "done", 1, repeat);
  if (stage === "failed" || stage === "blocked")
    return state("failed", current ? "blocked at " + current.title : "blocked", 1, repeat);
  if (stage === "cancelled") return taskState(stage);
  const human = stage === "waiting" && (waitingOn === "human" || !waitingOn);
  const label =
    stage === "waiting"
      ? "waiting for " + (human ? "you" : waitingOn === "ci" ? "CI" : "review")
      : (current?.title ?? stage);
  return state(stage === "queued" ? null : human ? "you" : "partial", label + " " + k + "/" + n, n ? k / n : null, repeat);
}
export function parallelState(p: { width: number | null; elements: { completed: number; failed: number } }) {
  const {
    width,
    elements: { completed, failed },
  } = p;
  if (!width) return state();
  return state(
    failed ? "failed" : completed === width ? "done" : "partial",
    "×" + width + " · " + completed + "/" + width + (failed ? " · " + failed + " failed" : ""),
    failed ? 1 : completed / width,
  );
}
