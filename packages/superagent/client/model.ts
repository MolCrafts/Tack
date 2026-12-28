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
const KIND: Record<string, string> = { ci: "CI fix", review: "Review", reply: "Reply", request: "Request" };

/** How the inbox names a task: a red branch by its commit, everything else by its number. */
const refOf = (task: Work) =>
  originOf(task) === "ci" && task.brokenSha ? `${task.base} · ${short(task.brokenSha)}` : `#${task.number}`;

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
            ? `${task.history.length} attempt${task.history.length > 1 ? "s" : ""}${last.turns !== undefined ? ` · ${last.turns} turn${last.turns === 1 ? "" : "s"}` : ""}`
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

/* --------------------------------------------------------------------------
 * Superagent Standalone Daemon Monitor Model (shared Mission-Control grammar)
 * -------------------------------------------------------------------------- */

export const MONITOR_COLUMNS = ["Queued", "Working", "Waiting CI", "Review", "Blocked", "Done Today"] as const;
export type MonitorColumn = (typeof MONITOR_COLUMNS)[number];
export type MonitorTone = "working" | "waiting" | "needs-user" | "blocked" | "landed";

export interface MonitorTask {
  id: string;
  task: Work;
  column: MonitorColumn;
  tone: MonitorTone;
  statusLabel: string;
  kind: string;
  ref: string;
  isHandoff: boolean;
  isToday: boolean;
}

const WATCH_POLICIES = [
  ["ci", "Fix CI", "ci"],
  ["pullRequests", "Review PRs", "review"],
  ["issues", "Reply Issues", "reply"],
] as const;

const watchEnabled = (w: { ci?: string[]; pullRequests?: boolean; issues?: boolean } | undefined, key: string) =>
  key === "ci" ? Boolean(w?.ci?.length) : Boolean((w as Record<string, unknown> | undefined)?.[key]);

export function buildSuperagentModel(
  data: ReturnType<Engine["snapshot"]>,
  repoFilter: string,
  now: number,
) {
  const { config, paused, watch, health, tasks, effects } = data;
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const repos = [...new Set([...config.repos, ...tasks.map((t) => t.repo)])];
  const shownRepos = repos.filter((r) => !repoFilter || r === repoFilter);

  const visibleRaw = tasks.filter(
    (t) => (!repoFilter || t.repo === repoFilter) && (isActive(t) || now - t.updatedAt < 7 * DAY),
  );

  const items: MonitorTask[] = visibleRaw.map((task) => {
    const isToday = task.stage === "done" && task.updatedAt >= midnight;
    const isHandoff =
      Boolean(task.notes?.some((n) => n.kind === "labeled")) ||
      Boolean(task.branch && /(?:^|\/)autodev\b/i.test(task.branch));

    let column: MonitorColumn = "Queued";
    let tone: MonitorTone = "waiting";
    if (task.stage === "done") {
      column = "Done Today";
      tone = "landed";
    } else if (task.stage === "blocked" || task.stage === "failed") {
      column = "Blocked";
      tone = "blocked";
    } else if (task.stage === "running") {
      column = originOf(task) === "review" ? "Review" : "Working";
      tone = "working";
    } else if (task.stage === "waiting") {
      if (task.waitingOn === "ci") {
        column = "Waiting CI";
        tone = "waiting";
      } else if (task.waitingOn === "review") {
        column = "Review";
        tone = "waiting";
      } else {
        column = "Queued";
        tone = "needs-user";
      }
    } else {
      column = "Queued";
      tone = "waiting";
    }

    return {
      id: task.key,
      task,
      column,
      tone,
      statusLabel: stage(task, now),
      kind: KIND[originOf(task)] ?? "Request",
      ref: refOf(task),
      isHandoff,
      isToday,
    };
  });

  const counts = {
    all: items.length,
    working: items.filter((i) => i.tone === "working").length,
    waitingCi: items.filter((i) => i.column === "Waiting CI").length,
    waitingReview: items.filter((i) => i.column === "Review" && i.tone === "waiting").length,
    needsUser: items.filter((i) => i.tone === "needs-user").length,
    blocked: items.filter((i) => i.tone === "blocked").length,
    doneToday: items.filter((i) => i.isToday).length,
  };

  // Daemon Health Strip (4 KPI tiles)
  const runningTasks = items.filter((i) => i.task.stage === "running");
  const codexCount = runningTasks.filter((i) => i.task.driver === "codex").length;
  const claudeCount = runningTasks.filter((i) => i.task.driver === "claude").length;
  const handoffs = items.filter((i) => i.isHandoff && i.task.stage !== "done" && i.task.stage !== "cancelled");
  const failedWrites = effects.failed.length;

  const metrics = [
    {
      key: "poll",
      label: "GitHub Polling",
      value: paused
        ? "Paused"
        : health.pollError
          ? `Failed ${health.pollFailures}×`
          : health.lastPollAt
            ? `Healthy · ${ago(health.lastPollAt, now)}`
            : "Starting…",
      sub: health.pollError ? health.pollError.split("\n")[0] : `${shownRepos.length} repo${shownRepos.length === 1 ? "" : "s"} watched · ${config.botLogin}`,
      tone: paused ? "warning" : health.pollError ? "danger" : "success",
    },
    {
      key: "outbox",
      label: "Outbox Writes",
      value: failedWrites > 0 ? `${failedWrites} failed` : "0 failed",
      sub: failedWrites > 0 ? "GitHub writes retrying in order" : `Receipts verified as ${config.botLogin}`,
      tone: failedWrites > 0 ? "danger" : "neutral",
    },
    {
      key: "workers",
      label: "Active Workers",
      value:
        runningTasks.length > 0
          ? [codexCount > 0 && `${codexCount} Codex`, claudeCount > 0 && `${claudeCount} Claude`].filter(Boolean).join(" · ")
          : "Idle",
      sub: runningTasks.length > 0 ? "Sandboxed per-PR checkouts" : `Default driver: ${config.defaultDriver}`,
      tone: runningTasks.length > 0 ? "accent" : "neutral",
    },
    {
      key: "handoffs",
      label: "Autodev Handoffs",
      value: `${handoffs.length} active PR${handoffs.length === 1 ? "" : "s"}`,
      sub: handoffs.length > 0 ? `${handoffs.filter((h) => h.column === "Waiting CI").length} checking CI · tack label` : "Ready for tack-labeled PRs",
      tone: handoffs.length > 0 ? "warning" : "neutral",
    },
  ];

  // Repository × Status Matrix Rows
  const repoRows = shownRepos.map((repo) => {
    const own = items.filter((i) => i.task.repo === repo);
    const cells = new Map<string, { id: string; tone: MonitorTone; tooltip: string; raw: MonitorTask }[]>(
      MONITOR_COLUMNS.map((c) => [c, []]),
    );
    for (const item of own) {
      // Only show today's completed tasks in Done Today cell to keep density focused
      if (item.column === "Done Today" && !item.isToday) continue;
      cells.get(item.column)?.push({
        id: item.id,
        tone: item.tone,
        tooltip: `${item.ref} · ${item.task.title || item.id} (${item.statusLabel})`,
        raw: item,
      });
    }
    const policy = watch[repo];
    const watchSummary =
      WATCH_POLICIES.filter(([k]) => watchEnabled(policy, k))
        .map(([k, lbl]) => (k === "ci" ? `CI: ${policy?.ci?.join(", ")}` : lbl))
        .join(" · ") || "Watches off";
    const repoHandoffs = own.filter((i) => i.isHandoff && i.task.stage !== "done").length;
    return {
      id: repo,
      title: repo,
      subtitle: watchSummary,
      accentNote: repoHandoffs > 0 ? `${repoHandoffs} Autodev PR handoff${repoHandoffs === 1 ? "" : "s"}` : undefined,
      cells,
    };
  });

  // Activity River slices (12 buckets over the last 6 hours)
  const WINDOW_MS = 6 * 3600_000;
  const BUCKETS = 12;
  const from = now - WINDOW_MS;
  const stepMs = WINDOW_MS / BUCKETS;
  const riverSlices = Array.from({ length: BUCKETS }, (_, i) => {
    const lo = from + i * stepMs;
    const hi = lo + stepMs;
    let active = 0;
    let done = 0;
    for (const t of visibleRaw) {
      if (t.stage === "done" && t.updatedAt >= lo && t.updatedAt < hi) done += 1;
      const inHistory = t.history.some((h) => h.startedAt < hi && (h.endedAt ?? now) > lo);
      const inLive = t.live && t.live.startedAt < hi && now > lo;
      if (inHistory || inLive) active += 1;
    }
    return { active, done, from: lo };
  });

  // Watch origin counts for ActivityRiver right slot
  const watchBadges = [
    ...WATCH_POLICIES.map(([k, label, origin]) => ({
      label,
      value: shownRepos.some((r) => watchEnabled(watch[r], k))
        ? String(visibleRaw.filter((t) => isActive(t) && originOf(t) === origin).length)
        : "off",
      tone: origin === "ci" ? "warning" : origin === "review" ? "accent" : "neutral",
    })),
    { label: "Autodev PRs", value: String(handoffs.length), tone: "success" },
  ];

  // Triage Rail: Needs You + Clickable Cross-Filter Valves + Done Today Ticker
  const needsYou = items.filter((i) => i.tone === "needs-user");
  const valves = [];
  const ciItems = items.filter((i) => i.column === "Waiting CI");
  const reviewItems = items.filter((i) => i.column === "Review" && i.tone === "waiting");
  const blockedItems = items.filter((i) => i.tone === "blocked" || (i.task.stage === "queued" && i.task.failures > 0));

  if (ciItems.length > 0) {
    valves.push({
      id: "valve:ci",
      title: "Waiting on CI",
      subtitle: [...new Set(ciItems.map((i) => i.task.repo.split("/").pop()))].slice(0, 2).join(" · "),
      value: String(ciItems.length),
      tone: "warning",
      slugs: new Set(ciItems.map((i) => i.id)),
    });
  }
  if (handoffs.length > 0) {
    valves.push({
      id: "valve:handoffs",
      title: "Autodev Handoffs",
      subtitle: "tack-labeled PRs & branches",
      value: String(handoffs.length),
      tone: "success",
      slugs: new Set(handoffs.map((i) => i.id)),
    });
  }
  if (reviewItems.length > 0) {
    valves.push({
      id: "valve:review",
      title: "Waiting on Review",
      subtitle: "Fresh-session & maintainer reviews",
      value: String(reviewItems.length),
      tone: "accent",
      slugs: new Set(reviewItems.map((i) => i.id)),
    });
  }
  if (blockedItems.length > 0) {
    valves.push({
      id: "valve:blocked",
      title: "Blocked & Retries",
      subtitle: `${counts.blocked} blocked · ${items.filter((i) => i.task.failures > 0).length} with failures`,
      value: String(blockedItems.length),
      tone: "danger",
      slugs: new Set(blockedItems.map((i) => i.id)),
    });
  }

  const doneToday = items
    .filter((i) => i.isToday)
    .sort((a, b) => b.task.updatedAt - a.task.updatedAt)
    .slice(0, 6);

  const headline = paused
    ? `Superagent paused · ${counts.all} recent tasks across ${shownRepos.length} repo${shownRepos.length === 1 ? "" : "s"}`
    : health.pollError
      ? `GitHub polling failed ${health.pollFailures}× · check App connectivity`
      : counts.needsUser > 0
        ? `${counts.needsUser} task${counts.needsUser === 1 ? "" : "s"} waiting for your reply · ${counts.working} active`
        : counts.waitingCi > 0
          ? `${counts.waitingCi} PR${counts.waitingCi === 1 ? "" : "s"} waiting on CI · ${counts.working} active across ${shownRepos.length} repo${shownRepos.length === 1 ? "" : "s"}`
          : `GitHub Daemon watching ${shownRepos.length} repo${shownRepos.length === 1 ? "" : "s"} · ${counts.working} active · ${counts.doneToday} done today`;

  return {
    repos,
    shownRepos,
    items,
    counts,
    metrics,
    repoRows,
    river: { from, to: now, slices: riverSlices },
    watchBadges,
    needsYou,
    valves,
    doneToday,
    headline,
  };
}

/** Identify Superagent tasks that are PR handoffs from Autodev (tack-labeled or autodev branch). */
export function isAutodevHandoff(task: Task | null | undefined): boolean {
  if (!task) return false;
  if (task.notes?.some((n) => n.kind === "labeled")) return true;
  return Boolean(task.branch && /(?:^|\/)autodev\b/i.test(task.branch));
}

/** Match a live Superagent task to an Autodev item slug (by branch, title, or summary). */
export function matchSuperagentTask(tasks: readonly Task[] | null | undefined, slug: string | null | undefined): Task | null {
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

export { steps, stripAnsi, short, clock, ago, isActive, originOf, KIND, refOf, DAY };
