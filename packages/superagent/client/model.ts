import type { Engine } from "../src/core/engine.ts";
type Work = ReturnType<Engine["snapshot"]>["tasks"][number];
import { duration } from "../../../scripts/plugin-viewers/format.ts";
const span = (ms: number) => duration(0, ms);
const ESC = String.fromCharCode(27);
const stripAnsi = (text: string) =>
  String(text ?? "")
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*[A-Za-z]/, "")))
    .join("");
const ago = (at: number, now: number) => (at ? `${span(now - at).split(" ")[0]} ago` : "");
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const short = (sha?: string) => String(sha ?? "").slice(0, 7);
const ACTIVE = ["queued", "running", "waiting"];
const isActive = (task: Work) => ACTIVE.includes(task.stage);
const DAY = 86_400_000;
const originOf = (task: Work) => task.origin ?? "request";
const KIND = { ci: "CI fix", review: "Review", reply: "Reply", request: "Request" };
/** How the inbox names a task: a red branch by its commit, everything else by its number. */
const refOf = (task: Work) =>
  originOf(task) === "ci" && task.brokenSha ? `${task.base} · ${short(task.brokenSha)}` : `#${task.number}`;
/** The pushed commit's checks, from what GitHub said of the commit as a whole; older tasks only know that something was reported. */
function checksStep(task: Work, fixing: boolean) {
  if (task.pushedSha === undefined) return { status: "pending", elapsed: "" };
  if (fixing) return { status: "failed", elapsed: `failed on ${short(task.ci?.sha ?? task.pushedSha)} · fixing` };
  const state = task.ci?.sha === task.pushedSha ? task.ci?.state : undefined;
  if (state === "success") return { status: "completed", elapsed: `passed on ${short(task.pushedSha)}` };
  if (state === "failure") return { status: "failed", elapsed: `failed on ${short(task.pushedSha)}` };
  if (task.stage === "waiting" && task.waitingOn === "ci") return { status: "running", elapsed: `running on ${short(task.pushedSha)}` };
  return { status: "skipped", elapsed: "no result reported" };
}
function steps(task: Work, now: number) {
  const origin = originOf(task);
  const last = task.history[task.history.length - 1];
  const first = task.notes[0];
  const answered = task.history.some((a) => a.outcome === "ready" || a.outcome === "waiting");
  const trigger = {
    title: { ci: "CI failed", review: "New commits", reply: "New issue", request: "Request" }[origin],
    status: "completed",
    elapsed:
      origin === "ci"
        ? `${task.base ?? ""} · ${short(task.brokenSha)}`
        : first
          ? `${first.actor ? `@${first.actor}` : "Tack"} · ${ago(first.at, now)}`
          : "",
  };
  const work = {
    title: { ci: "Fix", review: "Review", reply: "Reply", request: "Work" }[origin],
    status:
      task.stage === "running"
        ? "running"
        : answered
          ? "completed"
          : task.stage === "blocked" || task.stage === "failed"
            ? "failed"
            : "pending",
    elapsed:
      task.stage === "running" && task.live
        ? `attempt ${task.live.attempt} · ${span(now - task.live.startedAt)}`
        : task.stage === "queued" && task.nextRunAt && task.nextRunAt > now
          ? `retry in ${span(task.nextRunAt - now)}`
          : last
            ? `${task.history.length} attempt${task.history.length > 1 ? "s" : ""} · ${last.turns} turn${last.turns === 1 ? "" : "s"}`
            : "queued",
  };
  if (origin === "review" || origin === "reply") {
    const posted = task.stage === "done" && answered;
    return [
      trigger,
      work,
      {
        title: origin === "review" ? "Review posted" : "Reply posted",
        status: posted ? "completed" : "pending",
        elapsed: posted ? (origin === "review" ? `on ${short(task.reviewedSha)}` : ago(task.updatedAt, now)) : "",
      },
    ];
  }
  const pr = task.isPr ? task.number : task.prNumber;
  const fixing =
    task.pending.some((id) => id.startsWith("checks:")) ||
    (task.stage === "running" &&
      task.notes.some((n) => n.kind === "checks_failed" && n.at >= (last?.startedAt ?? 0) - 600_000));
  const checks = checksStep(task, fixing);
  const merge =
    task.stage === "done"
      ? { status: "completed", elapsed: task.summary ?? "merged" }
      : task.stage === "cancelled"
        ? { status: "skipped", elapsed: task.summary ?? "cancelled" }
        : task.stage === "waiting" && task.waitingOn === "review"
          ? { status: "running", elapsed: "waiting for a maintainer" }
          : { status: "pending", elapsed: "" };
  return [
    trigger,
    work,
    { title: "Pull request", status: pr !== undefined ? "completed" : "pending", elapsed: pr !== undefined ? `#${pr}` : "" },
    { title: "Checks", ...checks },
    { title: "Merge", ...merge },
  ];
}
export function stage(task: Work, now: number) {
  if (task.stage === "waiting")
    return "Waiting · " + { ci: "CI", review: "review", human: "you" }[task.waitingOn ?? "human"];
  if (task.stage === "running") return task.origin === "review" ? "Reviewing" : "Working";
  if (task.stage === "queued" && task.nextRunAt && task.nextRunAt > now) return "Waiting · retry";
  return task.stage;
}
export { steps, stripAnsi, short, clock, ago, isActive, originOf, KIND, refOf, DAY };
