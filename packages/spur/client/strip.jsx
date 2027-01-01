// What stands around the swarm: a quiet summary strip with secondary menus, a broken trunk alert, and the latest event.
import { Mark } from "./marks.jsx";
import { TONE_NAMES } from "./model.ts";

const { useEffect, useRef, useState } = React;

const SLOT_BARS = 8;
const DAY = 24 * 3_600_000;
/** The time of day, with the date once that is needed. */
export const stamp = (at) =>
  new Date(at).toLocaleString(undefined, { ...(Date.now() - Date.parse(at) > DAY && { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", second: "2-digit" });

/** Closes a floating secondary popover on outside click or Escape. */
function useDismiss(open, close) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) close();
    };
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, close]);
  return ref;
}

function Slots({ agents: { now, places } }) {
  const filled = places > 0 ? Math.round((now / places) * SLOT_BARS) : 0;
  return (
    <span className="ad-kpi" data-figure="slots" title={`${now} of ${places} agent slots active`}>
      <span className="ad-kpi-vis ad-slots" aria-hidden="true">
        {Array.from({ length: SLOT_BARS }, (_, i) => (
          <i key={i} data-on={i < filled || undefined} />
        ))}
      </span>
      <span className="ad-kpi-text">
        <b>
          {now}/{places}
        </b>
        <span>slots</span>
      </span>
    </span>
  );
}

/** Apple Activity-style micro ring for merged progress. */
function MergedRing({ merged, total }) {
  const ratio = total > 0 ? Math.min(1, merged / total) : 0;
  const r = 6.5;
  const circ = 2 * Math.PI * r;
  return (
    <span className="ad-kpi" title={`${merged} of ${total} items merged`}>
      <svg className="ad-ring" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="ad-ring-track" cx="9" cy="9" r={r} />
        {ratio > 0 && (
          <circle
            className="ad-ring-fill"
            cx="9"
            cy="9"
            r={r}
            strokeDasharray={`${(circ * ratio).toFixed(2)} ${circ.toFixed(2)}`}
            transform="rotate(-90 9 9)"
          />
        )}
      </svg>
      <span className="ad-kpi-text">
        <b>
          {merged}/{total}
        </b>
        <span>merged</span>
      </span>
    </span>
  );
}

function GatesGauge({ met, measured }) {
  const percent = Math.round((100 * met) / measured);
  return (
    <span className="ad-kpi" title={`${met} of ${measured} measured speed gates met`}>
      <span className="ad-gauge" aria-hidden="true">
        <i style={{ width: `${percent}%` }} />
      </span>
      <span className="ad-kpi-text">
        <b>{percent}%</b>
        <span>gates</span>
      </span>
    </span>
  );
}

function PaceKpi({ perHour, hours }) {
  return (
    <span className="ad-kpi" title={`${perHour} merged/h over ${hours} h`}>
      <svg className="ad-pace-icon" viewBox="0 0 14 14" aria-hidden="true">
        <path d="M1.5 10.5L5.2 6.8L8 9.2L12.5 3.5M9.5 3.5H12.5V6.5" />
      </svg>
      <span className="ad-kpi-text">
        <b>{perHour}/h</b>
        <span>pace</span>
      </span>
    </span>
  );
}

function FilterMenu({ counts, facet, onFacet }) {
  const [open, setOpen] = useState(false);
  const box = useDismiss(open, () => setOpen(false));
  const tones = ["working", "waiting", "deciding", "blocked", "merged"].filter((tone) => counts[tone] > 0 || tone === facet);
  if (tones.length === 0) return null;
  const active = facet !== "";
  return (
    <div className="ad-menu-wrap" ref={box}>
      <button
        type="button"
        className="ad-pill-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        data-active={active || undefined}
        onClick={() => setOpen((v) => !v)}
      >
        {active ? (
          <>
            <Mark tone={facet} />
            <span>{TONE_NAMES[facet]}</span>
            <b>{counts[facet]}</b>
          </>
        ) : (
          <span>Filter</span>
        )}
        <span className="ad-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="ad-popover tv-glass" role="menu" aria-label="Filter items by state">
          {active && (
            <button
              type="button"
              role="menuitem"
              className="ad-popover-row"
              onClick={() => {
                onFacet("");
                setOpen(false);
              }}
            >
              <span>All states</span>
            </button>
          )}
          {tones.map((tone) => (
            <button
              key={tone}
              type="button"
              role="menuitemradio"
              aria-checked={facet === tone}
              className="ad-popover-row"
              onClick={() => {
                onFacet(facet === tone ? "" : tone);
                setOpen(false);
              }}
            >
              <Mark tone={tone} />
              <span>{TONE_NAMES[tone]}</span>
              <b>{counts[tone]}</b>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function AreasMenu({ areas, area, onArea }) {
  const [open, setOpen] = useState(false);
  const box = useDismiss(open, () => setOpen(false));
  const current = areas.find(({ id }) => id === area);
  return (
    <div className="ad-menu-wrap" ref={box}>
      <button
        type="button"
        className="ad-pill-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        data-active={Boolean(current) || undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="tv-clip">{current ? current.name : `Areas`}</span>
        <b>{current ? `${current.merged}/${current.items.length}` : areas.length}</b>
        <span className="ad-caret" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div className="ad-popover tv-glass" role="menu" aria-label="Areas">
          {areas.map(({ id, name, merged, items }) => (
            <button
              key={id}
              type="button"
              role="menuitemradio"
              aria-checked={area === id}
              className="ad-popover-row"
              title={`${merged} of ${items.length} items merged`}
              onClick={() => {
                onArea(id);
                setOpen(false);
              }}
            >
              <span className="tv-clip">{name}</span>
              <b>
                {merged}/{items.length}
              </b>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Hover reveals the latest report preview; clicking opens the full Reports sheet. */
function ReportTrigger({ reports, onOpen }) {
  const [preview, setPreview] = useState(false);
  if (reports.length === 0) return null;
  const [{ at, text }] = reports;
  return (
    <div
      className="ad-menu-wrap"
      onPointerEnter={() => setPreview(true)}
      onPointerLeave={() => setPreview(false)}
    >
      <button
        type="button"
        className="ad-pill-btn"
        aria-label={`Report of ${stamp(at)}`}
        onFocus={() => setPreview(true)}
        onBlur={() => setPreview(false)}
        onClick={onOpen}
      >
        <span>Report</span>
        <b>{reports.length}</b>
      </button>
      {preview && (
        <div className="ad-popover ad-report-preview tv-glass" role="region" aria-label="Last report">
          <div className="tv-meta">{stamp(at)}</div>
          <p>{text}</p>
        </div>
      )}
    </div>
  );
}

export function Telemetry({ run, model, facet, onFacet, area, onArea, onReports, onMetrics }) {
  const { pace } = run;
  const { counts, gates, stages, trunk, items } = model;
  const merged = stages.find(({ name }) => name === "Merged")?.items.length ?? 0;
  const toMerge = stages.find(({ name }) => name === "To merge")?.items ?? [];
  const merging = toMerge.filter(({ tone }) => tone === "working").length;
  const waiting = toMerge.length - merging;
  const summaryTip = `${trunk.name}: ${waiting} to merge${merging > 0 ? `, ${merging} merging` : ""} · ${pace.merged.perHour} merged/h for ${pace.merged.hours} h`;
  return (
    <div className="ad-summary">
      <button type="button" className="ad-summary-figures" title={summaryTip} onClick={onMetrics}>
        <Slots agents={pace.agents} />
        <MergedRing merged={merged} total={items.length} />
        {gates.measured > 0 && <GatesGauge met={gates.met} measured={gates.measured} />}
        <PaceKpi perHour={pace.merged.perHour} hours={pace.merged.hours} />
      </button>
      <div className="ad-summary-actions">
        <FilterMenu counts={counts} facet={facet} onFacet={onFacet} />
        {model.areas.length > 0 && <AreasMenu areas={model.areas} area={area} onArea={onArea} />}
        <ReportTrigger reports={model.reports} onOpen={onReports} />
      </div>
    </div>
  );
}

/** Stands here only while it is so: compact scrolling ticker, expands on click. */
export function TrunkRed({ name, suite }) {
  const [open, setOpen] = useState(false);
  if (suite?.ok !== false) return null;
  const sha = suite.commit.slice(0, 7);
  const msg = `The complete suites failed on ${name} at ${stamp(suite.at)}.`;
  return (
    <section className="ad-notice" data-tone="danger" data-open={open || undefined} aria-label="Trunk red">
      <button type="button" className="ad-notice-bar" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Mark tone="blocked" />
        <b className="tv-mono">{sha}</b>
        <span className="ad-notice-ticker">
          <span className="ad-notice-track">{msg}</span>
        </span>
        <span className="ad-notice-chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <p className="ad-notice-detail">
          {msg} Target branch <b className="tv-mono">{name}</b> (<span className="tv-mono">{sha}</span>) is holding merges until green.
        </p>
      )}
    </section>
  );
}

export function LiveBar({ latest, live, onItem }) {
  if (!latest) return null;
  return (
    <div className="ad-live">
      <button type="button" className="ad-live-btn" onClick={() => onItem?.(latest.slug)}>
        <Mark tone={latest.tone} pulse={live} />
        <b className="tv-mono">{latest.slug}</b>
        <span className="tv-clip">{latest.said}</span>
        {latest.value && <b data-tone="success">{latest.value}</b>}
        <span className="tv-meta tv-mono">{stamp(latest.at)}</span>
      </button>
    </div>
  );
}
