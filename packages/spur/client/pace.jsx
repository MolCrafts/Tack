// Pace detail inspector & formatting helpers (../src/pace.ts).
import { Icon, Inspector, Section, Table } from "../../../scripts/plugin-viewers/parts.jsx";
import { duration } from "../../../scripts/plugin-viewers/format.ts";

const longSpan = (pace) => pace.to - pace.from > 20 * 3600000;

export const clock = (pace, t) =>
  new Date(t).toLocaleString(undefined, {
    ...(longSpan(pace) && { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  });

export const startOf = (pace, i) => pace.from + i * pace.sliceMin * 60000;

export const span = (minutes) => {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.round((minutes / 60) * 10) / 10;
  return `${h} h`;
};

/** Full pace breakdown inspector: waiting queues + per-slice agent/merge table. */
export function PaceDetail({ pace, live, close, onPickSlug }) {
  const { agents, merged, restarts, sliceMin } = pace;
  return (
    <Inspector
      label="Pace & Queue"
      title="Run Pace & Queue"
      meta={[
        `${merged.total} merged in ${merged.hours} h`,
        `${agents.places} agents max`,
        restarts > 0 && `carried on ${restarts} time${restarts === 1 ? "" : "s"}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      close={close}
    >
      {pace.waiting.map(({ why, items }) => (
        <Section key={why} label={`${why} (${items.length})`}>
          <Table
            columns={["Item", live ? "Waiting" : "Since"]}
            rows={items.map((item) => [
              onPickSlug ? (
                <button type="button" className="tv-line ad-pick-row" onClick={() => onPickSlug(item.slug)}>
                  <span>
                    <span className="tv-mono tv-strong">{item.slug}</span>
                    {item.for && <span className="tv-meta tv-clip">{item.for}</span>}
                  </span>
                  <span className="tv-grow" />
                  <Icon name="chevron-right" size={12} />
                </button>
              ) : (
                <>
                  <span className="tv-mono">{item.slug}</span>
                  {item.for && <div className="tv-meta">{item.for}</div>}
                </>
              ),
              <span className="ad-nowrap">{live ? duration(item.since) : clock(pace, Date.parse(item.since))}</span>,
            ])}
          />
        </Section>
      ))}
      <Section label={`Every ${span(sliceMin)}`}>
        <Table
          columns={["From", "Agents", "Merged"]}
          rows={pace.slices.map((s, i) => [clock(pace, startOf(pace, i)), s.agents, s.merged]).reverse()}
        />
      </Section>
    </Inspector>
  );
}
