// Composable Molab Run Card — embeddable inside Research TriageRail / Index,
// or reused by Compute / Taskforge without duplicating card markup.
import { Icon, Pill } from "../../../scripts/plugin-viewers/parts.jsx";
import { RailCard } from "../../../scripts/plugin-viewers/mission.jsx";
import { age } from "./model.ts";

export function MolabRunCard({ node, citedBy = [], onOpenSide, onOpenTab, onQuote }) {
  if (!node?.latest) return null;
  const latest = node.latest;
  const attempts = node.attempts ?? [latest];
  const prevFailed = attempts.slice(1).find((a) => a.status === "failed");
  const metaLine = [
    latest.experimentName,
    latest.id && `attempt ${latest.id}`,
    prevFailed && (prevFailed.id ? `(${prevFailed.id} failed)` : "1 prior failed"),
    age(latest.startedAt),
  ]
    .filter(Boolean)
    .join(" · ");

  const citedSummary =
    citedBy.length > 1
      ? `${citedBy[0]} · +${citedBy.length - 1}`
      : citedBy[0] || "Session run";

  return (
    <RailCard accent>
      <div className="mc-rail-head">
        <span className="tv-row" style={{ gap: 6, minWidth: 0 }}>
          <span className="mc-plugin-tag">Molab</span>
          <span className="tv-strong tv-mono tv-clip">{node.name}</span>
        </span>
        <Pill status={node.status} />
      </div>
      {metaLine && <div className="tv-meta">{metaLine}</div>}
      <div className="mc-inset-box">
        <div className="mc-kv-row">
          <span className="tv-meta">Cited by</span>
          <span className="tv-mono tv-clip">{citedSummary}</span>
        </div>
        {latest.executor?.backend && (
          <div className="mc-kv-row">
            <span className="tv-meta">Executor</span>
            <span className="tv-mono">{latest.executor.backend}</span>
          </div>
        )}
      </div>
      <div className="tv-row" style={{ flexWrap: "wrap", gap: 6 }}>
        {onOpenSide && (
          <button type="button" className="mc-toolbar-btn" data-tone="accent" onClick={() => onOpenSide(node)}>
            Open Run
          </button>
        )}
        {onOpenTab && (
          <button type="button" className="mc-toolbar-btn" data-tone="neutral" onClick={() => onOpenTab(node)}>
            Full Tab
            <Icon name="external" size={12} />
          </button>
        )}
        {onQuote && (
          <button type="button" className="mc-toolbar-btn" data-tone="neutral" onClick={() => onQuote(node)}>
            Quote
          </button>
        )}
      </div>
    </RailCard>
  );
}
