/** What the bot's monitor shows, made from the engine's snapshot (`api/rein`). */
import type { Engine } from "../src/core/engine.ts";
import { duration } from "../../../scripts/plugin-viewers/format.ts";

type Work = ReturnType<Engine["snapshot"]>["tasks"][number];

const span = (ms: number) => duration(0, ms);
export const ago = (at: number, now: number) => (at ? `${span(now - at).split(" ")[0]} ago` : "");
export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const short = (sha?: string) => String(sha ?? "").slice(0, 7);
const DAY = 86_400_000;
const ESC = String.fromCharCode(27);
export const stripAnsi = (text?: string) =>
  String(text ?? "")
    .split(ESC)
    .map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*[A-Za-z]/, "")))
    .join("");

export const KIND = { review: "Review", answer: "Answer" } as const;
export const isActive = (task: Pick<Work, "stage">) => task.stage === "queued" || task.stage === "running";
const retrying = (task: Work, now: number) => task.stage === "queued" && task.nextRunAt !== undefined && task.nextRunAt > now;

export function stage(task: Work, now: number): string {
  if (task.stage === "running") return task.mode === "review" ? "Reviewing" : "Working";
  return retrying(task, now) ? "Waiting · retry" : task.stage;
}

/** Asked, read, posted: how far a task is. */
export function steps(task: Work, now: number) {
  const review = task.mode === "review";
  const asked = task.notes.at(-1);
  const attempts = task.history.length;
  const read = task.stage === "done";
  const postFailed = read && Boolean(task.lastError);
  const posted = read && !postFailed;
  return [
    {
      title: asked?.kind === "pushed" ? "New commits" : asked?.kind === "opened" ? "New issue" : "Request",
      status: "completed",
      elapsed: asked ? `${asked.actor ? `@${asked.actor}` : "Rein"} · ${ago(asked.at, now)}` : "",
    },
    {
      title: KIND[task.mode],
      status: task.stage === "running" ? "running" : read ? "completed" : task.stage === "blocked" ? "failed" : task.stage === "cancelled" ? "skipped" : "pending",
      elapsed:
        task.stage === "running" && task.live
          ? `attempt ${task.live.attempt} · ${span(now - task.live.startedAt)}`
          : retrying(task, now)
            ? `retry in ${span(task.nextRunAt! - now)}`
            : attempts > 0
              ? `${attempts} attempt${attempts > 1 ? "s" : ""}`
              : "queued",
    },
    {
      title: review ? "Review posted" : "Answer posted",
      status: postFailed ? "failed" : posted ? "completed" : "pending",
      elapsed: postFailed ? "post failed" : !posted ? "" : review ? `on ${short(task.reviewedSha)}` : ago(task.updatedAt, now),
    },
  ];
}

export const MONITOR_COLUMNS = ["Queued", "Answering", "Reviewing", "Blocked", "Done Today"] as const;
export type MonitorColumn = (typeof MONITOR_COLUMNS)[number];
export type MonitorTone = "working" | "waiting" | "blocked" | "merged";

export interface MonitorTask {
  id: string;
  task: Work;
  /** Undefined: finished before today, or cancelled; only the table lists it. */
  column?: MonitorColumn;
  tone: MonitorTone;
  statusLabel: string;
  kind: string;
  ref: string;
  isToday: boolean;
}

const WATCHES = [
  ["pullRequests", "Review PRs"],
  ["issues", "Answer Issues"],
] as const;

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function buildReinModel(data: ReturnType<Engine["snapshot"]>, repoFilter: string, now: number) {
  const { config, paused, watch, health, tasks, effects } = data;
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const repos = [...new Set([...config.repos, ...tasks.map((t) => t.repo)])];
  const shownRepos = repos.filter((r) => !repoFilter || r === repoFilter);
  const shown = tasks.filter((t) => (!repoFilter || t.repo === repoFilter) && (isActive(t) || now - t.updatedAt < 7 * DAY));

  const items: MonitorTask[] = shown.map((task) => {
    const isToday = task.stage === "done" && task.updatedAt >= midnight;
    const [column, tone] = ((): [MonitorColumn | undefined, MonitorTone] => {
      switch (task.stage) {
        case "queued": return ["Queued", "waiting"];
        case "running": return [task.mode === "review" ? "Reviewing" : "Answering", "working"];
        case "blocked": return ["Blocked", "blocked"];
        case "done": return [isToday ? "Done Today" : undefined, "merged"];
        case "cancelled": return [undefined, "waiting"];
      }
    })();
    return { id: task.key, task, ...(column !== undefined && { column }), tone, statusLabel: stage(task, now), kind: KIND[task.mode], ref: `#${task.number}`, isToday };
  });

  const counts = {
    all: items.length,
    queued: items.filter((i) => i.column === "Queued").length,
    working: items.filter((i) => i.tone === "working").length,
    blocked: items.filter((i) => i.tone === "blocked").length,
    doneToday: items.filter((i) => i.isToday).length,
  };

  const running = items.filter((i) => i.task.stage === "running");
  const failedWrites = effects.failed.length;
  const metrics = [
    {
      key: "poll",
      label: "GitHub Polling",
      value: paused ? "Paused" : health.pollError ? `Failed ${health.pollFailures}×` : health.lastPollAt ? `Healthy · ${ago(health.lastPollAt, now)}` : "Starting…",
      sub: health.pollError ? health.pollError.split("\n")[0] : `${plural(shownRepos.length, "repo")} watched · ${config.botLogin}`,
      tone: paused ? "warning" : health.pollError ? "danger" : "success",
    },
    {
      key: "outbox",
      label: "Posts to GitHub",
      value: `${failedWrites} failed`,
      sub: failedWrites > 0 ? "See the message above" : `Posted as ${config.botLogin}`,
      tone: failedWrites > 0 ? "danger" : "neutral",
    },
    {
      key: "readers",
      label: "Active Readers",
      value: running.length > 0 ? String(running.length) : "Idle",
      sub: running.length > 0 ? "Each in a checkout of its own" : "Codex, read-only",
      tone: running.length > 0 ? "accent" : "neutral",
    },
  ];

  const repoRows = shownRepos.map((repo) => {
    const cells = new Map<string, { id: string; tone: MonitorTone; tooltip: string; raw: MonitorTask }[]>(MONITOR_COLUMNS.map((c) => [c, []]));
    for (const item of items)
      if (item.task.repo === repo && item.column !== undefined)
        cells.get(item.column)!.push({ id: item.id, tone: item.tone, tooltip: `${item.ref} · ${item.task.title || item.id} (${item.statusLabel})`, raw: item });
    const watched = WATCHES.filter(([key]) => watch[repo]?.[key]).map(([, label]) => label);
    return { id: repo, title: repo, subtitle: watched.join(" · ") || "Only when mentioned", cells };
  });

  // 12 buckets over the last 6 hours.
  const BUCKETS = 12;
  const from = now - 6 * 3_600_000;
  const stepMs = (now - from) / BUCKETS;
  const slices = Array.from({ length: BUCKETS }, (_, i) => {
    const lo = from + i * stepMs;
    const hi = lo + stepMs;
    return {
      from: lo,
      active: shown.filter((t) => t.history.some((h) => h.startedAt < hi && (h.endedAt ?? now) > lo)).length,
      done: shown.filter((t) => t.stage === "done" && t.updatedAt >= lo && t.updatedAt < hi).length,
    };
  });

  const watchBadges = WATCHES.map(([key, label]) => {
    const n = shownRepos.filter((r) => watch[r]?.[key]).length;
    return { label, value: n > 0 ? plural(n, "repo") : "off", tone: n > 0 ? "accent" : "neutral" };
  });

  const troubled = items.filter((i) => i.tone === "blocked" || (i.task.stage === "queued" && i.task.failures > 0));
  const valves = troubled.length === 0 ? [] : [
    {
      id: "valve:blocked",
      title: "Blocked & Retries",
      subtitle: `${counts.blocked} blocked · ${troubled.length - counts.blocked} to retry`,
      value: String(troubled.length),
      tone: "danger",
      slugs: new Set(troubled.map((i) => i.id)),
    },
  ];

  const across = plural(shownRepos.length, "repo");
  const headline = paused
    ? `Bot paused · ${plural(counts.all, "recent task")} across ${across}`
    : health.pollError
      ? `GitHub polling failed ${health.pollFailures}× · check App connectivity`
      : `Watching ${across} · ${counts.working} active · ${counts.doneToday} done today`;

  return {
    repos,
    shownRepos,
    items,
    counts,
    metrics,
    repoRows,
    river: { from, to: now, slices },
    watchBadges,
    valves,
    doneToday: items.filter((i) => i.isToday).sort((a, b) => b.task.updatedAt - a.task.updatedAt).slice(0, 6),
    headline,
  };
}
