import { Section, Step, Table, Log } from "../../../scripts/plugin-viewers/parts.jsx";
import css from "./series.css";

function Link({ url, children }) {
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?:#[\w-]+)?$/.test(url) ? (
    <a href={url} rel="noreferrer" target="_blank">
      {children}
    </a>
  ) : (
    children
  );
}
const pct = (value) => (100 * value).toFixed(2) + "%";
const short = (sha) => sha?.slice(0, 12);
const labels = {
  needs_evaluator: "Install an independent evaluator",
  verified: "Verified",
  pr_open: "PR opened",
  // Of runs before a review had to decide by itself.
  needs_human: "Review not settled",
  blocked: "Blocked",
};

function Measurements({ verdict }) {
  const { comparisons, rawTimes, tests, baseline } = verdict;
  return (
    <>
      {comparisons.length > 0 && (
        <Section label="End-to-end wall time">
          <div className="tv-scroll">
            <Table
              columns={["Case", "Before (ms)", "After (ms)", "Saving", "95% CI"]}
              rows={comparisons.map((row) => [
                row.caseId + " · " + row.role,
                row.beforeMs.toFixed(2),
                row.afterMs.toFixed(2),
                <strong
                  className="tv-series-saving"
                  data-tone={row.ci95[0] > 0 ? "success" : row.ci95[1] < 0 ? "danger" : "neutral"}
                >
                  {pct(row.reduction)}
                </strong>,
                row.ci95.map(pct).join(" to "),
              ])}
            />
          </div>
          <div className="tv-meta">
            Median paired saving over {comparisons[0].pairs} pairs. Timing baseline {short(baseline)}.
          </div>
          {rawTimes &&
            Object.entries(rawTimes).map(([name, pairs]) => (
              <details key={name}>
                <summary>{name} paired observations</summary>
                <div className="tv-scroll">
                  <Table
                    columns={["Pair", "Before (ms)", "After (ms)", "Saving"]}
                    rows={pairs.map(([before, after], i) => [
                      i + 1,
                      before.toFixed(3),
                      after.toFixed(3),
                      pct(1 - after / before),
                    ])}
                  />
                </div>
              </details>
            ))}
        </Section>
      )}
      <Section label="Independent checks">
        {tests.map((t) => (
          <div key={t.name} className="tv-series-row">
            <Step status={t.failed || t.skipped ? "failed" : "completed"} />
            {t.name} · {t.passed} passed · {t.failed} failed · {t.skipped} skipped
          </div>
        ))}
        {comparisons.map((row) => (
          <div className="tv-meta" key={row.caseId}>
            {row.caseId} max absolute error ·{" "}
            {Object.entries(row.maxErrors)
              .map(([k, v]) => k + " " + v.toExponential(3))
              .join(" · ")}
          </div>
        ))}
      </Section>
    </>
  );
}

export function Series({ run, pick }) {
  const value = run.value;
  const measured = value?.measured;
  const phases = run.progress.phases;
  const attempts = value?.attempts ?? [];
  const activity = run.lines.filter((x) => x.kind === "log").slice(-5);
  const plan = run.saved?.args?.pipeline ?? value?.pipeline ?? [];
  return (
    <div className="tv-scroll tv-series">
      <style>{css}</style>
      <div className="tv-series-layout">
        <header>
          <Section label={plan.join(" → ")}>
            <div className="tv-title">{value?.gap?.title || run.saved?.args?.goal || run.description}</div>
            <div className="tv-meta tv-series-row">
              {labels[value?.status] ?? run.phase} {value?.reason && " · " + value.reason}
              {value?.base && (
                <span className="tv-mono">
                  Base {short(value.base)} {value.head && " → " + short(value.head)}
                </span>
              )}
              {value?.pull && (
                <Link url={value.pull.url}>
                  {value.pull.repo} #{value.pull.number}
                </Link>
              )}
            </div>
            {value?.resumedFrom && (
              <div className="tv-meta">Reverified candidate from run {value.resumedFrom.runId}</div>
            )}
            {value?.gap?.source && (
              <details>
                <summary>Source and rationale</summary>
                <div className="tv-mono">{value.gap.source}</div>
                <pre>{value.gap.quote}</pre>
                <p>{value.gap.evidence}</p>
                {value.research?.approach}
              </details>
            )}
          </Section>
        </header>
        <aside>
          <Section label="Stages">
            <div className="tv-series-phases">
              {phases.map((p) => (
                <button
                  key={p.phase}
                  title={p.status}
                  className="tv-line"
                  data-current={p.status === "running"}
                  onClick={() => pick(p.phase)}
                >
                  <Step status={p.status} />
                  <span>{p.phase}</span>
                </button>
              ))}
            </div>
          </Section>
        </aside>
        <div>
          {activity.length > 0 && !value && (
            <Section label="Recent activity">
              <Log live={run.status === "running"}>{activity.map((l) => l.text).join("\n")}</Log>
            </Section>
          )}
          {measured && <Measurements verdict={measured.verdict} />}
          {value?.reviews?.length > 0 && (
            <Section label="Rein reviews">
              {value.reviews.map((review, i) => (
                <div key={i} className="tv-series-entry">
                  <div className="tv-series-row">
                    <Step status={review.verdict === "clean" ? "completed" : "failed"} />
                    <span className="tv-mono">{short(review.head_sha)}</span> {review.verdict.replaceAll("_", " ")}
                  </div>
                  <div className="tv-meta">{review.summary}</div>
                  {review.findings.map((f, n) => (
                    <div key={n} className="tv-meta">
                      <span className="tv-mono">
                        {f.path}:{f.line}
                      </span>{" "}
                      {f.severity} · {f.message}
                    </div>
                  ))}
                </div>
              ))}
            </Section>
          )}
          {attempts.length > 0 && (
            <Section label="Candidates">
              {attempts.map((item, i) => (
                <div key={i} className="tv-series-entry">
                  <div className="tv-series-row">
                    <Step status={item.accepted ? "completed" : "failed"} />
                    {item.title || item.stage}
                  </div>
                  <div className="tv-meta">
                    {item.accepted ? "Passed" : "Rejected"} · {short(item.head)} {item.reason}
                  </div>
                </div>
              ))}
            </Section>
          )}
          {value?.evidence && (
            <Section label="Molab evidence">
              {[
                ["Measurement", measured?.evidence],
                ["Summary", value.evidence],
              ].map(
                ([label, e]) =>
                  e && (
                    <div key={e.ref} className="tv-meta">
                      {label} · {e.ref}
                      <br />
                      <span className="tv-mono">SHA-256 {e.sha256}</span>
                    </div>
                  ),
              )}
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}
