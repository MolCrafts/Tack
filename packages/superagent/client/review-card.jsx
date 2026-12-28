// Composable Superagent Review & PR widget — embeddable inside Autodev (Classic Item Inspector & Pipeline Series)
// or standalone inside Superagent's own Monitor without duplicating UI code.
import { Pill, Icon } from "../../../scripts/plugin-viewers/parts.jsx";
import { RailCard } from "../../../scripts/plugin-viewers/mission.jsx";
import { useAction } from "../../../scripts/plugin-viewers/data.js";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import { isActive, isAutodevHandoff, matchSuperagentTask, refOf, short, stage, stripAnsi } from "./model.ts";

export { isAutodevHandoff, matchSuperagentTask };

const SUPERAGENT_API = "api/superagent";

function prHref(task) {
  try {
    const origin = new URL(task.url).origin;
    const num = task.isPr ? task.number : task.prNumber;
    return num !== undefined ? `${origin}/${task.repo}/pull/${num}` : task.url;
  } catch {
    return task.url;
  }
}

/**
 * Composable Superagent Review & CI widget.
 * Supports two inputs:
 * - `task`: live Superagent task from `/api/superagent` (with Retry/Cancel/Open PR actions)
 * - `reviews` + `pull`: commit-pinned Superagent review receipts (e.g. from Autodev Pipeline `run.value`)
 */
export function SuperagentReviewCard({ task, reviews, pull, onRefresh, now = Date.now() }) {
  const { act, busy, error } = useAction(SUPERAGENT_API, onRefresh);

  if (task) {
    const pr = task.isPr ? task.number : task.prNumber;
    const label = pr !== undefined ? `PR #${pr}` : refOf(task);
    const statusText = stage(task, now);
    const ciState = task.ci?.sha === task.pushedSha ? task.ci?.state : task.waitingOn === "ci" ? "running" : undefined;
    const ciLabel =
      ciState === "success"
        ? "Passed"
        : ciState === "failure"
          ? "Failed · fixing"
          : ciState === "running"
            ? "Running"
            : "Pending";
    const ciTone = ciState === "success" ? "success" : ciState === "failure" ? "danger" : ciState === "running" ? "warning" : "neutral";
    const lastEvent = task.live?.events?.at(-1);

    return (
      <RailCard accent>
        <div className="mc-rail-head">
          <span className="tv-row" style={{ gap: 6 }}>
            <span className="mc-plugin-tag">Superagent</span>
            <span className="tv-strong tv-mono">{label}</span>
          </span>
          <Pill status={statusText} />
        </div>
        <div className="tv-meta">
          {[task.repo, task.pushedSha && `head ${short(task.pushedSha)}`, task.driver].filter(Boolean).join(" · ")}
        </div>
        {task.summary && <div>{task.summary}</div>}
        <div className="mc-inset-box">
          <div className="mc-kv-row">
            <span className="tv-meta">GitHub CI</span>
            <span className="tv-mono" data-tone={ciTone}>
              {ciLabel}
            </span>
          </div>
          <div className="mc-kv-row">
            <span className="tv-meta">Attempts</span>
            <span className="tv-mono">
              {task.attempts}
              {task.failures > 0 ? ` · ${task.failures} failed` : ""}
            </span>
          </div>
          {lastEvent && (
            <div className="tv-meta tv-clip tv-mono">
              {task.live.driver} ({duration(task.live.startedAt)}): {stripAnsi(lastEvent.text)}
            </div>
          )}
        </div>
        {error && <div className="tv-meta" data-tone="danger">{error}</div>}
        <div className="tv-row" style={{ flexWrap: "wrap", gap: 6 }}>
          {prHref(task) && (
            <a className="mc-toolbar-btn" data-tone="accent" href={prHref(task)} target="_blank" rel="noreferrer" style={{ textDecoration: "none" }}>
              Open {label}
              <Icon name="external" size={12} />
            </a>
          )}
          {task.stage !== "running" && task.stage !== "done" && (
            <button
              type="button"
              className="mc-toolbar-btn"
              data-tone="neutral"
              disabled={busy}
              onClick={() => act({ action: "retry", task: task.key })}
            >
              Run Again
            </button>
          )}
          {isActive(task) && (
            <button
              type="button"
              className="mc-toolbar-btn"
              data-tone="danger"
              disabled={busy}
              onClick={() => act({ action: "cancel", task: task.key })}
            >
              Cancel
            </button>
          )}
        </div>
      </RailCard>
    );
  }

  if (Array.isArray(reviews) && reviews.length > 0) {
    const latest = reviews.at(-1);
    const clean = latest.verdict === "clean" || latest.verdict === "approved";
    return (
      <RailCard accent>
        <div className="mc-rail-head">
          <span className="tv-row" style={{ gap: 6 }}>
            <span className="mc-plugin-tag">Superagent</span>
            <span className="tv-strong">{pull ? `PR #${pull.number}` : "Independent Review"}</span>
          </span>
          <Pill status={clean ? "Done" : "Needs user"}>{latest.verdict.replaceAll("_", " ")}</Pill>
        </div>
        {reviews.map((r) => (
          <div key={r.reviewId} className="mc-inset-box">
            <div className="mc-kv-row">
              <span className="tv-mono tv-strong">
                {r.author ? `${r.author} · ` : ""}
                {short(r.headSha)}
              </span>
              {r.url && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:#[\w-]+)?$/.test(r.url) && (
                <a href={r.url} target="_blank" rel="noreferrer" className="tv-meta">
                  {r.author && `${r.author} · `}
                  {r.headSha?.slice(0, 12)} · {r.verdict.replaceAll("_", " ")}
                </a>
              )}
            </div>
            <div>{r.summary}</div>
            {r.findings?.length > 0 && (
              <div>
                {r.findings.map((f, i) => (
                  <div key={i} className="tv-meta tv-mono">
                    {f.path}:{f.line} · {f.message}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </RailCard>
    );
  }

  return null;
}
