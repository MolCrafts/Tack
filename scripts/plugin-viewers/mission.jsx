// Shared @tack/ui Mission-Control primitives for high-density multi-agent plugins
// (Autodev, Superagent, and future plugins). Bundled by scripts/plugin-viewers/build.mjs.
import { Field, Icon } from "./parts.jsx";
import css from "./mission.css";

export { css as missionCss };

const { useLayoutEffect, useMemo, useRef, useState } = React;

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const TONES = ["working", "waiting", "needs-user", "blocked", "merged"];

function useSize() {
  const ref = useRef(null);
  const [size, set] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => set({ width: el.clientWidth, height: el.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, []);
  return [ref, size];
}

export function MissionShell({ stage, rail }) {
  return (
    <div className="mc-shell">
      <div className="mc-stage">{stage}</div>
      {rail}
    </div>
  );
}

export function MissionHeader({ headline, activeFilter, onClearFilter, extraRight, facets, activeFacet, onFacet }) {
  return (
    <div className="mc-head">
      <div className="mc-title-row">
        <h2 className="mc-headline">{headline}</h2>
        <div className="tv-row">
          {activeFilter && (
            <button type="button" className="mc-filter-pill" onClick={onClearFilter}>
              <span>{activeFilter}</span>
              <Icon name="close" size={11} />
            </button>
          )}
          {extraRight}
        </div>
      </div>
      {facets && facets.length > 0 && (
        <div className="mc-facets" role="group" aria-label="Filter items by state">
          {facets.map(([key, label, count, dotTone]) => (
            <button
              key={key}
              type="button"
              className="mc-chip"
              aria-pressed={activeFacet === key}
              onClick={() => onFacet(activeFacet === key && key !== "all" ? "all" : key)}
            >
              {dotTone && <i className="mc-dot" data-tone={dotTone} />}
              <span>{label}</span>
              <b>{count}</b>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function MetricStrip({ items }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="mc-metrics">
      {items.map((item) => (
        <div key={item.key ?? item.label} className="mc-metric">
          <span className="tv-label">{item.label}</span>
          <span className="mc-metric-val" data-tone={item.tone}>
            {item.value}
          </span>
          {item.sub && <span className="tv-meta">{item.sub}</span>}
        </div>
      ))}
    </div>
  );
}

/** Generic Vogel-spiral dot-cluster pipeline flow (O(1) SVG paths for 10–2,000+ items). */
export function SwarmFlow({ stages, backArc, filterIds, selectedId, onSelect, renderHover, stageBadges }) {
  const [ref, { width, height }] = useSize();
  const [hovered, setHovered] = useState(null);

  const W = Math.max(480, width || 900);
  const H = Math.max(260, height || 340);
  const cy = Math.round(H * 0.48);
  const padX = Math.max(46, Math.min(72, W * 0.065));
  const usableW = Math.max(200, W - padX * 2);
  const nStages = Math.max(1, stages.length);

  const layout = useMemo(() => {
    const maxCount = Math.max(1, ...stages.map((s) => s.items.length));
    const maxR = Math.max(18, Math.min(54, usableW / (nStages * 2.55), cy - 58));

    const clusters = stages.map((stage, i) => {
      const x = nStages === 1 ? W / 2 : padX + (i / (nStages - 1)) * usableW;
      const count = stage.items.length;
      const r = count === 0 ? 12 : Math.max(15, Math.min(maxR, Math.sqrt(count / maxCount) * maxR * 0.92 + 12));
      const scale = count > 0 ? r / Math.sqrt(count) : 0;
      const dots = stage.items.map((item, k) => {
        const rad = count === 1 ? 0 : Math.sqrt(k + 0.5) * scale;
        const ang = k * GOLDEN_ANGLE;
        return { item, x: x + rad * Math.cos(ang), y: cy + rad * Math.sin(ang) };
      });
      return { stage, x, y: cy, r, dots };
    });

    return { clusters, allDots: clusters.flatMap((c) => c.dots) };
  }, [stages, W, H, cy, padX, usableW, nStages]);

  const { litPaths, dimPaths, strokeSize } = useMemo(() => {
    const lit = Object.fromEntries(TONES.map((t) => [t, []]));
    const dim = Object.fromEntries(TONES.map((t) => [t, []]));
    const total = layout.allDots.length;
    const stroke = total > 400 ? 4.2 : total > 120 ? 5.2 : total > 30 ? 6.4 : 8.2;
    for (const d of layout.allDots) {
      const matched = !filterIds || filterIds.has(d.item.id);
      const bucket = matched ? lit : dim;
      (bucket[d.item.tone] ?? bucket.working).push(`M${d.x.toFixed(1)} ${d.y.toFixed(1)}h0`);
    }
    return { litPaths: lit, dimPaths: dim, strokeSize: stroke };
  }, [layout.allDots, filterIds]);

  function findNearest(e) {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return null;
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;
    let best = null;
    let least = 18 * 18;
    for (const d of layout.allDots) {
      const dist = (d.x - px) ** 2 + (d.y - py) ** 2;
      if (dist < least) {
        least = dist;
        best = d;
      }
    }
    return best;
  }

  const activeDot = hovered ?? layout.allDots.find((d) => d.item.id === selectedId) ?? null;

  return (
    <div className="mc-card mc-swarm-card">
      <div className="mc-swarm-wrap" ref={ref}>
        {width > 0 && (
          <svg
            className="mc-swarm-svg"
            viewBox={`0 0 ${W} ${H}`}
            role="img"
            aria-label={`Pipeline flow across ${stages.length} stages, ${layout.allDots.length} items`}
            style={{ cursor: hovered ? "pointer" : undefined }}
            onPointerMove={(e) => setHovered(findNearest(e))}
            onPointerLeave={() => setHovered(null)}
            onClick={(e) => {
              const hit = findNearest(e);
              if (hit) onSelect(hit.item.id);
            }}
          >
            {layout.clusters.slice(0, -1).map((a, i) => {
              const b = layout.clusters[i + 1];
              const flow = Math.min(a.stage.items.length, b.stage.items.length) + 1;
              const half = Math.max(3, Math.min(20, Math.sqrt(flow) * 2.2));
              const mx = (a.x + b.x) / 2;
              return (
                <path
                  key={a.stage.name}
                  className="mc-ribbon"
                  d={`M${a.x} ${cy - half} C${mx} ${cy - half} ${mx} ${cy - half} ${b.x} ${cy - half} L${b.x} ${cy + half} C${mx} ${cy + half} ${mx} ${cy + half} ${a.x} ${cy + half} Z`}
                />
              );
            })}

            {backArc && (() => {
              const from = layout.clusters.findLast((c) => backArc.fromNames.includes(c.stage.name));
              const to = layout.clusters.find((c) => backArc.toNames.includes(c.stage.name));
              if (!from || !to || from.x <= to.x) return null;
              const arcTop = Math.max(24, cy - Math.max(from.r, to.r) - 56);
              return (
                <g>
                  <path
                    className="mc-arc"
                    data-tone={backArc.tone ?? "blocked"}
                    d={`M${from.x} ${cy - from.r - 8} C${from.x} ${arcTop} ${to.x} ${arcTop} ${to.x} ${cy - to.r - 8}`}
                  />
                  <text x={(from.x + to.x) / 2} y={Math.max(16, arcTop - 4)} textAnchor="middle" className="mc-arc-label">
                    {backArc.label}
                  </text>
                </g>
              );
            })()}

            {layout.clusters.map((c) => (
              <circle
                key={c.stage.name}
                cx={c.x}
                cy={c.y}
                r={c.r + 6}
                className={c.stage.items.length === 0 ? "mc-empty-ring" : "mc-halo"}
              />
            ))}

            {TONES.map(
              (tone) =>
                dimPaths[tone].length > 0 && (
                  <path key={"dim-" + tone} d={dimPaths[tone].join(" ")} className="mc-dots" data-tone={tone} data-dim="true" strokeWidth={strokeSize} />
                ),
            )}
            {TONES.map(
              (tone) =>
                litPaths[tone].length > 0 && (
                  <path key={"lit-" + tone} d={litPaths[tone].join(" ")} className="mc-dots" data-tone={tone} strokeWidth={strokeSize} />
                ),
            )}
            {activeDot && <circle cx={activeDot.x} cy={activeDot.y} r={strokeSize * 0.7 + 4.5} className="mc-focus-ring" />}

            {layout.clusters.map(({ stage, x, r, dots }) => {
              const labelY = Math.min(H - 36, cy + r + 24);
              const firstId = dots[0]?.item.id;
              const compactSub = W < 760 ? (stage.compactSubtitle ?? String(stage.items.length || "—")) : stage.subtitle;
              return (
                <g
                  key={stage.name}
                  className="mc-cluster-hit"
                  textAnchor="middle"
                  {...(firstId && {
                    role: "button",
                    tabIndex: 0,
                    "aria-label": `${stage.name}: ${stage.subtitle}`,
                    onFocus: () => setHovered(dots[0]),
                    onBlur: () => setHovered(null),
                    onClick: (e) => {
                      e.stopPropagation();
                      onSelect(firstId);
                    },
                    onKeyDown: (e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect(firstId);
                      }
                    },
                  })}
                >
                  <text x={x} y={labelY} className="mc-stage-name">
                    {stage.name}
                  </text>
                  <text x={x} y={labelY + 15} className="mc-stage-sub" data-warn={stage.warn || undefined}>
                    {compactSub}
                  </text>
                </g>
              );
            })}
          </svg>
        )}

        {/* Optional composable stage badges (e.g. "Superagent · 14 PRs" under Merge) */}
        {stageBadges &&
          width > 0 &&
          layout.clusters.map(({ stage, x, r }) => {
            const badge = stageBadges[stage.name];
            if (!badge) return null;
            const top = Math.min(H - 22, cy + r + 45);
            return (
              <span key={stage.name} className="mc-stage-badge" style={{ left: x, top }}>
                {badge}
              </span>
            );
          })}

        {hovered && renderHover && (
          <div
            className="mc-hover-card"
            style={{
              left: Math.max(8, Math.min(W - 272, hovered.x - 132)),
              ...(hovered.y > 120 ? { bottom: H - hovered.y + 14 } : { top: hovered.y + 14 }),
            }}
          >
            {renderHover(hovered.item)}
          </div>
        )}
      </div>
    </div>
  );
}

/** Generic Activity / Concurrency River with completion pulses and keyboard ←/→ scrubbing. */
export function ActivityRiver({
  label,
  headline,
  subtitle,
  slices,
  cap,
  formatSlice,
  startLabel,
  midLabel,
  endLabel,
  rightSlot,
  ariaLabel,
}) {
  const [at, setAt] = useState(null);
  if (!slices || slices.length === 0) return null;

  const W = 960;
  const H = 76;
  const n = slices.length;
  const wide = W / n;
  const most = Math.max(cap ?? 0, ...slices.map((s) => s.active), 1);
  const topPulse = Math.max(...slices.map((s) => s.done), 1);
  const y = (v) => H - 4 - (v / most) * (H - 12);
  const linePts = slices.map((s, i) => `${((i + 0.5) * wide).toFixed(1)} ${y(s.active).toFixed(1)}`).join("L");
  const slice = at === null ? undefined : slices[at];
  const scrubbed = slice && formatSlice ? formatSlice(slice, at) : null;

  function onKeyDown(e) {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setAt((cur) => (cur === null ? 0 : Math.min(n - 1, cur + 1)));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setAt((cur) => (cur === null ? n - 1 : Math.max(0, cur - 1)));
    } else if (e.key === "Escape") {
      setAt(null);
    }
  }

  return (
    <section className="mc-card mc-river" aria-label={ariaLabel ?? label}>
      <div className="mc-river-head">
        <span className="tv-label">{label}</span>
        <b>{scrubbed ? scrubbed.headline : headline}</b>
        <span className="tv-meta tv-clip">{scrubbed ? scrubbed.subtitle : subtitle}</span>
        <span className="tv-grow" />
        {rightSlot}
      </div>
      <svg
        className="mc-river-svg"
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        role="img"
        tabIndex={0}
        aria-label={ariaLabel ?? `${label}: ${headline}. Use left and right arrow keys to inspect slices.`}
        onKeyDown={onKeyDown}
        onPointerMove={(e) => {
          const { left, width } = e.currentTarget.getBoundingClientRect();
          setAt(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - left) / width) * n))));
        }}
        onPointerLeave={() => setAt(null)}
        onBlur={() => setAt(null)}
      >
        <rect width={W} height={H} fill="transparent" />
        {cap > 0 && <path d={`M0 ${y(cap)}H${W}`} className="mc-river-limit" />}
        {n > 1 && <path d={`M${wide / 2} ${H - 4}L${linePts}L${W - wide / 2} ${H - 4}Z`} className="mc-river-area" />}
        <path d={n > 1 ? "M" + linePts : `M0 ${y(slices[0].active)}H${W}`} className="mc-river-line" />
        {slices.map((s, i) => {
          if (s.done <= 0) return null;
          const tall = Math.max(6, (s.done / topPulse) * (H * 0.45));
          const thick = Math.min(18, Math.max(3, wide - 4));
          return (
            <rect
              key={i}
              className="mc-river-bar"
              opacity={at === null || at === i ? 0.92 : 0.35}
              x={(i + 0.5) * wide - thick / 2}
              y={H - 4 - tall}
              width={thick}
              height={tall}
              rx={2}
            />
          );
        })}
        {at !== null && <path d={`M${(at + 0.5) * wide} 0V${H - 4}`} className="mc-river-cursor" />}
        <path d={`M0 ${H - 4}H${W}`} className="mc-river-base" />
      </svg>
      <div className="mc-river-ends tv-meta">
        <span>{startLabel}</span>
        <span>{midLabel}</span>
        <span>{endLabel}</span>
      </div>
    </section>
  );
}

/** Generic high-density Row × Column micro-cell Matrix (Area × Stage or Repo × Status). */
export function ClusterMatrix({ rowHeader, columns, rows, filterIds, onSelect, renderTip }) {
  const [tip, setTip] = useState(null);

  return (
    <div className="mc-card mc-matrix-card">
      <table className="mc-matrix-table">
        <thead>
          <tr>
            <th className="mc-row-cell">{rowHeader}</th>
            {columns.map((col) => (
              <th key={col}>{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td className="mc-row-cell">
                <div className="tv-row">
                  {row.badge && <span className="mc-row-badge">{row.badge}</span>}
                  <span className="tv-strong tv-clip">{row.title}</span>
                </div>
                {row.subtitle && <div className="tv-meta">{row.subtitle}</div>}
                {row.accentNote && <div className="mc-row-accent">{row.accentNote}</div>}
              </td>
              {columns.map((col) => {
                const list = row.cells.get(col) ?? [];
                if (list.length === 0) {
                  return (
                    <td key={col}>
                      <span className="tv-meta">—</span>
                    </td>
                  );
                }
                const cols = Math.min(12, Math.max(4, Math.ceil(Math.sqrt(list.length * 1.6))));
                const cell = list.length > 80 ? 6 : 8;
                const step = cell + 2.5;
                const rowCount = Math.ceil(list.length / cols);
                const w = cols * step;
                const h = rowCount * step;
                return (
                  <td key={col}>
                    <svg
                      className="mc-matrix-svg"
                      width={w}
                      height={h}
                      viewBox={`0 0 ${w} ${h}`}
                      role="img"
                      aria-label={`${row.title} ${col}: ${list.length}`}
                      onPointerMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const cx = Math.floor((e.clientX - rect.left) / step);
                        const cy = Math.floor((e.clientY - rect.top) / step);
                        const hit = list[cy * cols + cx];
                        setTip(hit ?? null);
                      }}
                      onPointerLeave={() => setTip(null)}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const cx = Math.floor((e.clientX - rect.left) / step);
                        const cy = Math.floor((e.clientY - rect.top) / step);
                        const hit = list[cy * cols + cx] ?? list[0];
                        if (hit) onSelect(hit.id);
                      }}
                    >
                      {list.map((item, idx) => {
                        const gx = (idx % cols) * step;
                        const gy = Math.floor(idx / cols) * step;
                        const dim = filterIds ? !filterIds.has(item.id) : false;
                        return (
                          <rect
                            key={item.id}
                            className="mc-mcell"
                            data-tone={item.tone}
                            data-dim={dim || undefined}
                            x={gx}
                            y={gy}
                            width={cell}
                            height={cell}
                            rx={2}
                          >
                            <title>{item.tooltip ?? item.id}</title>
                          </rect>
                        );
                      })}
                    </svg>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {tip && renderTip && <div className="mc-matrix-tip tv-meta">{renderTip(tip)}</div>}
    </div>
  );
}

/** Generic searchable, progressively paginated table for high-scale inspection. */
export function StreamTable({
  items,
  columns,
  searchLabel = "Filter items",
  searchPlaceholder = "Search…",
  filterIds,
  matchesQuery,
  renderRow,
  onSelect,
  pageSize = 100,
}) {
  const [queryText, setQueryText] = useState("");
  const [limit, setLimit] = useState(pageSize);

  const visible = useMemo(() => {
    const q = queryText.trim().toLowerCase();
    return items.filter((item) => {
      if (filterIds && !filterIds.has(item.id)) return false;
      if (!q) return true;
      return matchesQuery(item, q);
    });
  }, [items, filterIds, queryText, matchesQuery]);

  return (
    <div className="mc-card mc-stream-card">
      <div className="mc-stream-bar">
        <Field
          aria-label={searchLabel}
          placeholder={searchPlaceholder}
          value={queryText}
          onChange={(e) => {
            setQueryText(e.target.value);
            setLimit(pageSize);
          }}
        />
        <span className="tv-meta">
          Showing {Math.min(limit, visible.length)} of {visible.length}
        </span>
      </div>
      <table className="mc-stream-table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visible.slice(0, limit).map((item) => (
            <tr key={item.id} className="mc-stream-row" onClick={() => onSelect(item.id)}>
              {renderRow(item)}
            </tr>
          ))}
        </tbody>
      </table>
      {visible.length > limit && (
        <button type="button" className="tv-tinted" onClick={() => setLimit((n) => n + pageSize)}>
          Show {pageSize} more ({visible.length - limit} remaining)
        </button>
      )}
    </div>
  );
}

export function TriageRail({ ariaLabel, children }) {
  return (
    <section className="mc-rail" aria-label={ariaLabel}>
      {children}
    </section>
  );
}

export function RailCard({ label, meta, tone, accent, children }) {
  return (
    <div className="mc-rail-card" data-accent={accent || undefined}>
      {label && (
        <div className="mc-rail-head">
          <span className="tv-label" data-tone={tone}>
            {label}
          </span>
          {meta && <span className="tv-meta">{meta}</span>}
        </div>
      )}
      {children}
    </div>
  );
}

export function ValveList({ label = "Bottleneck Valves", hint = "Click to filter", valves, activeId, onToggle, emptyText, footer }) {
  return (
    <RailCard label={label} meta={hint}>
      {valves.length > 0 ? (
        valves.map((v) => (
          <button
            key={v.id}
            type="button"
            className="mc-valve"
            aria-pressed={activeId === v.id}
            onClick={() => onToggle(v.id)}
          >
            <span className="mc-valve-info">
              <span className="tv-strong tv-clip">{v.title}</span>
              <span className="tv-meta tv-clip">{v.subtitle}</span>
            </span>
            <span className="mc-valve-val" data-tone={v.tone}>
              {v.value}
            </span>
          </button>
        ))
      ) : (
        <div className="tv-meta">{emptyText}</div>
      )}
      {footer}
    </RailCard>
  );
}

export function TickerList({ label, items, onSelect, rightAction }) {
  if (!items || items.length === 0) return null;
  return (
    <div className="mc-rail-card">
      <div className="mc-rail-head">
        <span className="tv-label">{label}</span>
        {rightAction}
      </div>
      {items.map((item) => (
        <button key={item.id} type="button" className="mc-ticker-row" onClick={() => onSelect(item.id)}>
          <span className="tv-mono tv-clip tv-grow">{item.title}</span>
          {item.badge && <span className="tv-meta mc-nowrap">{item.badge}</span>}
          <Icon name="chevron-right" size={12} />
        </button>
      ))}
    </div>
  );
}

export function RailBack({ label, onClick }) {
  return (
    <button type="button" className="mc-back-btn" onClick={onClick}>
      <Icon name="back" size={13} />
      {label}
    </button>
  );
}
