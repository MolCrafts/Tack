import {
  ContextBar,
  EmptyState,
  ErrorBar,
  Field,
  IconButton,
  Pane,
  Picker,
  Pill,
  Section,
  Select,
  TextArea,
} from "../../../scripts/plugin-viewers/parts.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { query } from "../../../scripts/plugin-viewers/format.ts";
import honeCss from "./hone.css";

const { useMemo, useState } = React;
const endpoint = "api/tack/hone";

const STATUS_BADGE = {
  running: { tone: "working", label: "Running" },
  paused: { tone: "waiting", label: "Paused" },
  completed: { tone: "done", label: "Completed" },
  stopped: { tone: "waiting", label: "Stopped" },
  failed: { tone: "failed", label: "Failed" },
};

const BOARD_KINDS = [
  { id: "all", label: "All" },
  { id: "breakthrough", label: "Breakthrough", tone: "done" },
  { id: "dead_end", label: "Dead end", tone: "failed" },
  { id: "bottleneck", label: "Bottleneck", tone: "waiting" },
  { id: "combined", label: "Combined", tone: "working" },
];

const kindMeta = (kind) => BOARD_KINDS.find((k) => k.id === kind) ?? { label: kind, tone: "neutral" };
const marginTone = (pct, ok = true) => (!ok || pct >= 95 ? "danger" : pct >= 70 ? "warning" : "success");
const fmtScore = (n) => `${Number(n ?? 0).toFixed(2)}×`;
const fmtHours = (h) => `+${Number(h ?? 0).toFixed(1)}h`;
const seriesClass = (index) => `hn-s${index % 6}`;

/** Collect ordered unique benchmark system names across all versions of a run. */
function collectSystems(versions) {
  const names = [];
  const seen = new Set();
  for (const v of versions ?? []) {
    for (const sys of v.systems ?? []) {
      if (sys.name && !seen.has(sys.name)) {
        seen.add(sys.name);
        names.push(sys.name);
      }
    }
  }
  return names;
}

function Sheet({ title, mono, meta, close, children }) {
  return (
    <aside tabIndex={-1} className="tv-inspector hn-sheet" aria-label={title}>
      <header>
        <h2 className={mono ? "tv-mono" : undefined}>{title}</h2>
        <IconButton icon="close" label="Close" onClick={close} />
      </header>
      <div className="tv-scroll" key={title}>
        {meta && <div className="tv-meta">{meta}</div>}
        {children}
      </div>
    </aside>
  );
}

function StartSheet({ data, sessionId, close, select, refresh }) {
  const { act, busy, error } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const val = (k) => String(form.get(k) ?? "").trim();
    const target = val("target");
    if (!target) return;
    act(
      {
        action: "run",
        session: sessionId,
        target,
        goal: val("goal") || undefined,
        oracle: val("oracle") || undefined,
        device: val("device") || undefined,
        agents: Number(val("agents")) || 4,
        rounds: Number(val("rounds")) || 6,
        hours: Number(val("hours")) || 24,
        verifierDir: val("verifierDir"),
        verifierCommand: val("verifierCommand"),
        notes: val("notes") || undefined,
        provider: val("provider") || data.provider,
      },
      (res) => {
        if (res?.runId) select(res.runId);
        close();
      },
    );
  }
  const providerList = [...new Set([data.provider, ...(data.providers ?? [])].filter(Boolean))];
  return (
    <Sheet title="Start Hone Run" meta="Single-component optimization" close={close}>
      <Section>
        <form className="tv-form" onSubmit={submit}>
          <label>
            Target component
            <Field name="target" required placeholder="e.g. md/acemd-engine or potential/lj-cuda" />
          </label>
          <label>
            Optimization goal
            <Field name="goal" placeholder="e.g. Maximize ns/day vs OpenMM within NVE drift budget" />
          </label>
          <div className="hn-form-row">
            <label>
              Reference oracle
              <Field name="oracle" placeholder="OpenMM" defaultValue="OpenMM" />
            </label>
            <label>
              Parallel agents
              <Field name="agents" type="number" min="1" max="32" defaultValue="4" />
            </label>
          </div>
          <div className="hn-form-row">
            <label>
              Verifier GPU / compute
              <Field name="device" placeholder="NVIDIA L40S · molq" />
            </label>
            <label>
              Rounds
              <Field name="rounds" type="number" min="1" defaultValue="6" />
            </label>
            <label>
              Hours
              <Field name="hours" type="number" min="1" defaultValue="24" />
            </label>
          </div>
          <label>
            Verifier directory (copied and locked at the start)
            <Field name="verifierDir" required placeholder="/path/to/verifier" />
          </label>
          <label>
            Verifier command, run in that copy
            <Field name="verifierCommand" required placeholder="python3 verify.py" />
          </label>
          <label>
            How to build, test and time here (optional)
            <TextArea name="notes" />
          </label>
          {providerList.length > 0 && (
            <label>
              Worker provider
              <Select name="provider" defaultValue={data.provider}>
                {providerList.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </Select>
            </label>
          )}
          {error && <ErrorBar message={error} />}
          <button type="submit" className="tv-primary" disabled={busy}>
            Start Hone
          </button>
        </form>
      </Section>
    </Sheet>
  );
}

function PostBoardSheet({ run, close, refresh }) {
  const { act, busy, error } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const val = (k) => String(form.get(k) ?? "").trim();
    const text = val("text");
    if (!text) return;
    act(
      {
        action: "board",
        run: run.id,
        kind: val("kind") || "bottleneck",
        agent: val("agent") || "maintainer",
        version: val("version") || undefined,
        text,
      },
      () => close(),
    );
  }
  return (
    <Sheet title="Post to Board" meta={run.target} close={close}>
      <Section>
        <form className="tv-form" onSubmit={submit}>
          <div className="hn-form-row">
            <label>
              Category
              <Select name="kind" defaultValue="breakthrough">
                {BOARD_KINDS.filter((k) => k.id !== "all").map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.label}
                  </option>
                ))}
              </Select>
            </label>
            <label>
              Version (optional)
              <Select name="version" defaultValue="">
                <option value="">None</option>
                {run.versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.id} ({fmtScore(v.score)})
                  </option>
                ))}
              </Select>
            </label>
          </div>
          <label>
            Author
            <Field name="agent" defaultValue="maintainer" />
          </label>
          <label>
            Finding / dead-end / bottleneck
            <TextArea name="text" required placeholder="Share what worked, what failed, or which kernel is now the bottleneck…" />
          </label>
          {error && <ErrorBar message={error} />}
          <button type="submit" className="tv-primary" disabled={busy}>
            Post Finding
          </button>
        </form>
      </Section>
    </Sheet>
  );
}

function TightenVerifierSheet({ run, close, refresh }) {
  const { act, busy, error } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const val = (k) => String(form.get(k) ?? "").trim();
    act(
      {
        action: "verifier",
        run: run.id,
        verifierDir: val("verifierDir"),
        changelog: val("changelog") || undefined,
        holdoutScope: val("holdoutScope") || undefined,
      },
      () => close(),
    );
  }
  return (
    <Sheet title={`Tighten to v${run.verifier.version + 1}`} meta={run.target} close={close}>
      <Section>
        <form className="tv-form" onSubmit={submit}>
          <label>
            Protocol changelog
            <TextArea name="changelog" required placeholder="e.g. Closed shortcut in neighbor-list rebuild; added PME reciprocal check" />
          </label>
          <label>
            Directory of the stricter verifier (copied and locked; it judges the best version again)
            <Field name="verifierDir" required />
          </label>
          <label>
            Holdout scope (optional)
            <Field name="holdoutScope" defaultValue={run.verifier.holdoutScope ?? ""} />
          </label>
          {error && <ErrorBar message={error} />}
          <button type="submit" className="tv-primary" disabled={busy}>
            Upgrade Protocol
          </button>
        </form>
      </Section>
    </Sheet>
  );
}

function VersionSheet({ run, version, close, onSelectVersion, onPromote, busy }) {
  const isBest = run.bestVersionId === version.id;
  const isPromoted = run.promotedVersionId === version.id;
  const maxRatio = Math.max(run.baselineScore, ...version.systems.map((s) => s.ratio), 1);
  return (
    <Sheet
      title={version.id}
      mono
      meta={[version.author, fmtHours(version.hours), `protocol v${version.protocol}`, version.commit].filter(Boolean).join(" · ")}
      close={close}
    >
      <Section>
        <div className="hn-kv-list">
          <div className="hn-kv">
            <span className="hn-kv-k">Verdict</span>
            <span className="hn-kv-v">
              {version.invalidatedBy ? (
                <Pill color="failed">Invalidated by v{version.invalidatedBy}</Pill>
              ) : version.ok ? (
                <Pill color="done">{isPromoted ? "Promoted" : isBest ? "Frontier Best" : "Verified"}</Pill>
              ) : (
                <Pill color="failed">Rejected</Pill>
              )}
            </span>
          </div>
          <div className="hn-kv">
            <span className="hn-kv-k">Geomean speedup</span>
            <span className="hn-kv-v tv-mono">{fmtScore(version.score)}</span>
          </div>
          <div className="hn-kv">
            <span className="hn-kv-k">Peak accuracy margin</span>
            <span className="hn-kv-v tv-mono">{Math.round(version.marginPct)}%</span>
          </div>
          {version.holdout && (
            <div className="hn-kv">
              <span className="hn-kv-k">Holdout suite</span>
              <span className="hn-kv-v tv-mono">
                {version.holdout.passed}/{version.holdout.total}
              </span>
            </div>
          )}
        </div>
      </Section>

      <Section label="Change">
        <strong>{version.title}</strong>
        {version.note && <p style={{ margin: "6px 0 0" }}>{version.note}</p>}
      </Section>

      {version.parents?.length > 0 && (
        <Section label="Combined from">
          <div className="hn-parents">
            {version.parents.map((pid) => (
              <button key={pid} type="button" className="hn-ver-btn" onClick={() => onSelectVersion(pid)}>
                {pid}
              </button>
            ))}
          </div>
        </Section>
      )}

      {version.systems?.length > 0 && (
        <Section label={`Systems vs ${run.verifier.oracle}`}>
          <div className="hn-bars">
            {version.systems.map((sys) => (
              <div key={sys.name} className="hn-bar-row">
                <div className="hn-bar-meta">
                  <span className="hn-bar-name">
                    {sys.name}
                    {sys.atoms && <small>{sys.atoms}</small>}
                  </span>
                  <span className="hn-bar-val">
                    {fmtScore(sys.ratio)}
                    {sys.throughput && <small>{sys.throughput}</small>}
                  </span>
                </div>
                <div className="hn-track">
                  <div className="hn-fill" style={{ width: `${Math.min(100, (sys.ratio / maxRatio) * 100)}%` }} />
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {version.checks?.length > 0 && (
        <Section label="Physics checks">
          <div className="hn-bars">
            {version.checks.map((chk) => (
              <div key={chk.name} className="hn-bar-row">
                <div className="hn-bar-meta">
                  <span className="hn-bar-name">{chk.name}</span>
                  <span className="hn-bar-val">
                    {Math.round(chk.marginPct)}%
                    {chk.detail && <small>{chk.detail}</small>}
                  </span>
                </div>
                <div className="hn-track">
                  <div
                    className="hn-fill"
                    data-tone={marginTone(chk.marginPct, chk.ok)}
                    style={{ width: `${Math.min(100, chk.marginPct)}%` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {version.ok && !version.invalidatedBy && !isPromoted && (
        <Section>
          <button type="button" className="tv-primary" disabled={busy} onClick={() => onPromote(version.id)}>
            Promote {version.id}
          </button>
        </Section>
      )}
    </Sheet>
  );
}

function FrontierChart({ run, systemNames, focusSeries, onFocusSeries, selectedId, onSelect }) {
  const [hover, setHover] = useState(null);
  const [hoverSeries, setHoverSeries] = useState(null);
  const versions = run.versions ?? [];
  const activeSeries = focusSeries ?? hoverSeries;

  const geom = useMemo(() => {
    const W = 720;
    const H = 236;
    const pad = { top: 16, right: 18, bottom: 26, left: 42 };
    const iw = W - pad.left - pad.right;
    const ih = H - pad.top - pad.bottom;
    const maxH = Math.max(1, ...versions.map((v) => v.hours));
    const allRatios = versions.flatMap((v) => [v.score, ...(v.systems ?? []).map((s) => s.ratio)]);
    const maxS = Math.max(run.baselineScore * 1.5, ...allRatios) * 1.12;
    const xOf = (h) => pad.left + (h / maxH) * iw;
    const yOf = (s) => pad.top + ih - (s / maxS) * ih;

    // Geomean step-frontier path across accepted frontier points
    let best = run.baselineScore;
    let stepD = `M ${xOf(0).toFixed(1)} ${yOf(best).toFixed(1)}`;
    let areaD = `M ${xOf(0).toFixed(1)} ${yOf(0).toFixed(1)} L ${xOf(0).toFixed(1)} ${yOf(best).toFixed(1)}`;
    for (const v of versions) {
      if (v.ok && !v.invalidatedBy && v.score > best) {
        const x = xOf(v.hours).toFixed(1);
        stepD += ` L ${x} ${yOf(best).toFixed(1)} L ${x} ${yOf(v.score).toFixed(1)}`;
        areaD += ` L ${x} ${yOf(best).toFixed(1)} L ${x} ${yOf(v.score).toFixed(1)}`;
        best = v.score;
      }
    }
    const endX = xOf(maxH).toFixed(1);
    stepD += ` L ${endX} ${yOf(best).toFixed(1)}`;
    areaD += ` L ${endX} ${yOf(best).toFixed(1)} L ${endX} ${yOf(0).toFixed(1)} Z`;

    // Per-system monotonic step-frontier paths
    const series = systemNames.map((sysName, idx) => {
      let sysBase = run.baselineScore;
      for (const v of versions) {
        const entry = (v.systems ?? []).find((s) => s.name === sysName);
        if (entry?.baseline && entry.baseline > 0) {
          sysBase = entry.baseline;
          break;
        }
      }
      let sysBest = sysBase;
      let d = `M ${xOf(0).toFixed(1)} ${yOf(sysBest).toFixed(1)}`;
      const points = [];
      for (const v of versions) {
        const entry = (v.systems ?? []).find((s) => s.name === sysName);
        if (!entry) continue;
        const valid = v.ok && !v.invalidatedBy;
        const isBest = valid && entry.ratio > sysBest;
        if (isBest) {
          const x = xOf(v.hours).toFixed(1);
          d += ` L ${x} ${yOf(sysBest).toFixed(1)} L ${x} ${yOf(entry.ratio).toFixed(1)}`;
          sysBest = entry.ratio;
        }
        points.push({ v, ratio: entry.ratio, cx: xOf(v.hours), cy: yOf(entry.ratio), valid, isBest });
      }
      d += ` L ${endX} ${yOf(sysBest).toFixed(1)}`;
      return { name: sysName, cls: seriesClass(idx), d, best: sysBest, points };
    });

    // Protocol upgrade markers (first version where protocol increased)
    const protoUpgrades = [];
    let seenProto = 1;
    for (const v of versions) {
      if (v.protocol > seenProto) {
        protoUpgrades.push({ protocol: v.protocol, x: xOf(v.hours) });
        seenProto = v.protocol;
      }
    }

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      val: maxS * t,
      y: yOf(maxS * t),
    }));
    const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => ({
      val: maxH * t,
      x: xOf(maxH * t),
    }));

    return { W, H, pad, xOf, yOf, stepD, areaD, series, protoUpgrades, yTicks, xTicks };
  }, [run.baselineScore, versions, systemNames]);

  if (versions.length === 0) {
    return <div className="hn-empty-inline">No verified candidates yet. Submissions will plot on the frontier as agents report results.</div>;
  }

  const geoDim = activeSeries !== null && activeSeries !== "__geo__";
  const toggleSeries = (key) => onFocusSeries(focusSeries === key ? null : key);

  return (
    <>
      {geom.series.length > 0 && (
        <div className="hn-legend" role="group" aria-label="Filter frontier series" onMouseLeave={() => setHoverSeries(null)}>
          <button
            type="button"
            className="hn-legend-btn hn-s-geo"
            data-geo="true"
            data-active={focusSeries === "__geo__" || undefined}
            data-dim={geoDim || undefined}
            onMouseEnter={() => setHoverSeries("__geo__")}
            onClick={() => toggleSeries("__geo__")}
          >
            <span className="hn-legend-swatch" />
            <span>Geomean</span>
            <span className="hn-legend-val">{fmtScore(run.bestScore)}</span>
          </button>
          {geom.series.map((s) => {
            const focused = activeSeries === s.name;
            const dim = activeSeries !== null && !focused;
            return (
              <button
                key={s.name}
                type="button"
                className={`hn-legend-btn ${s.cls}`}
                data-active={focusSeries === s.name || undefined}
                data-dim={dim || undefined}
                onMouseEnter={() => setHoverSeries(s.name)}
                onClick={() => toggleSeries(s.name)}
              >
                <span className="hn-legend-swatch" />
                <span>{s.name}</span>
                <span className="hn-legend-val">{fmtScore(s.best)}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="hn-chart-wrap" onMouseLeave={() => setHover(null)}>
        <svg className="hn-chart-svg" viewBox={`0 0 ${geom.W} ${geom.H}`} role="img" aria-label="Multi-system speedup frontier over elapsed hours">
          {geom.yTicks.map((t, i) => (
            <g key={i}>
              <line className="hn-grid-line" x1={geom.pad.left} y1={t.y} x2={geom.W - geom.pad.right} y2={t.y} />
              <text className="hn-axis-text" x={geom.pad.left - 6} y={t.y + 3} textAnchor="end">
                {t.val.toFixed(1)}×
              </text>
            </g>
          ))}

          {geom.xTicks.map((t, i) => (
            <text key={i} className="hn-axis-text" x={t.x} y={geom.H - 6} textAnchor="middle">
              {t.val.toFixed(0)}h
            </text>
          ))}

          {/* Baseline oracle reference line */}
          <line
            className="hn-base-line"
            x1={geom.pad.left}
            y1={geom.yOf(run.baselineScore)}
            x2={geom.W - geom.pad.right}
            y2={geom.yOf(run.baselineScore)}
          />

          {/* Protocol upgrade markers */}
          {geom.protoUpgrades.map((p) => (
            <g key={p.protocol}>
              <line className="hn-proto-line" x1={p.x} y1={geom.pad.top} x2={p.x} y2={geom.H - geom.pad.bottom} />
              <text className="hn-axis-text" x={p.x + 4} y={geom.pad.top + 10}>
                v{p.protocol}
              </text>
            </g>
          ))}

          {/* Per-system frontier lines */}
          {geom.series.map((s) => {
            const focused = activeSeries === s.name;
            const dim = activeSeries !== null && !focused;
            return (
              <path
                key={s.name}
                className={`hn-sys-line ${s.cls}`}
                data-focus={focused || undefined}
                data-dim={dim || undefined}
                d={s.d}
              />
            );
          })}

          {/* Geomean frontier area + primary step line */}
          <path className="hn-step-area" data-dim={geoDim || undefined} d={geom.areaD} />
          <path className="hn-step-line" data-dim={geoDim || undefined} d={geom.stepD} />

          {/* Focused system dots when a single system is highlighted */}
          {geom.series
            .filter((s) => activeSeries === s.name)
            .map((s) =>
              s.points.map((pt) => {
                const selected = selectedId === pt.v.id;
                return (
                  <g
                    key={`${s.name}-${pt.v.id}`}
                    className={`hn-dot ${s.cls}`}
                    onMouseEnter={() =>
                      setHover({ v: pt.v, focusName: s.name, focusRatio: pt.ratio, pctX: (pt.cx / geom.W) * 100, pctY: (pt.cy / geom.H) * 100 })
                    }
                    onClick={() => onSelect(pt.v.id)}
                  >
                    {selected && <circle className="hn-dot-sel" cx={pt.cx} cy={pt.cy} r={8.5} />}
                    {!pt.valid ? (
                      <g className="hn-dot-fail">
                        <line x1={pt.cx - 3.5} y1={pt.cy - 3.5} x2={pt.cx + 3.5} y2={pt.cy + 3.5} />
                        <line x1={pt.cx + 3.5} y1={pt.cy - 3.5} x2={pt.cx - 3.5} y2={pt.cy + 3.5} />
                      </g>
                    ) : (
                      <circle className={pt.isBest ? "hn-dot-best" : "hn-dot-ok"} cx={pt.cx} cy={pt.cy} r={pt.isBest ? 4.5 : 3.2} />
                    )}
                  </g>
                );
              }),
            )}

          {/* Geomean version dots */}
          {versions.map((v) => {
            const cx = geom.xOf(v.hours);
            const cy = geom.yOf(v.score);
            const rejected = !v.ok || Boolean(v.invalidatedBy);
            const selected = selectedId === v.id;
            return (
              <g
                key={v.id}
                className="hn-dot hn-s-geo"
                data-dim={geoDim || undefined}
                onMouseEnter={() => setHover({ v, pctX: (cx / geom.W) * 100, pctY: (cy / geom.H) * 100 })}
                onClick={() => onSelect(v.id)}
              >
                {selected && <circle className="hn-dot-sel" cx={cx} cy={cy} r={8.5} />}
                {rejected ? (
                  <g className="hn-dot-fail">
                    <line x1={cx - 3.5} y1={cy - 3.5} x2={cx + 3.5} y2={cy + 3.5} />
                    <line x1={cx + 3.5} y1={cy - 3.5} x2={cx - 3.5} y2={cy + 3.5} />
                  </g>
                ) : (
                  <circle className={v.frontier ? "hn-dot-best" : "hn-dot-ok"} cx={cx} cy={cy} r={v.frontier ? 4.5 : 3.2} />
                )}
              </g>
            );
          })}
        </svg>

        {hover && (
          <div className="hn-tooltip" style={{ left: `${Math.min(82, Math.max(18, hover.pctX))}%`, top: `${hover.pctY}%` }}>
            <div className="hn-tooltip-top">
              <strong className="tv-mono">{hover.v.id}</strong>
              <span className="tv-mono">
                {hover.focusName ? `${hover.focusName} ${fmtScore(hover.focusRatio)}` : `Geomean ${fmtScore(hover.v.score)}`}
              </span>
            </div>
            <div className="hn-tooltip-title">{hover.v.title}</div>
            {hover.v.systems?.length > 0 && (
              <div className="hn-tooltip-sys">
                {hover.v.systems.map((sys) => {
                  const idx = Math.max(0, systemNames.indexOf(sys.name));
                  return (
                    <div key={sys.name} className={`hn-tooltip-row ${seriesClass(idx)}`}>
                      <span className="hn-tooltip-name">
                        <span className="hn-tooltip-dot" />
                        {sys.name}
                      </span>
                      <span className="tv-mono">{fmtScore(sys.ratio)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}

export default function View({ sessionId, revision, tabActions, full, toggle, back, chat }) {
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [screen, setScreen] = useState("frontier");
  const [boardFilter, setBoardFilter] = useState("all");
  const [focusSeries, setFocusSeries] = useState(null);
  const [sheet, setSheet] = useState(null); // null | { type: "start" | "version" | "board" | "verifier", id?: string }

  const listUrl = query(endpoint, { session: sessionId });
  const list = useJson(listUrl, revision, 6000);
  const runs = list.data?.runs ?? [];
  const activeRunId = selectedRunId && runs.some((r) => r.id === selectedRunId) ? selectedRunId : runs[0]?.id ?? null;

  const detailUrl = activeRunId ? query(endpoint, { run: activeRunId }) : null;
  const detail = useJson(detailUrl, revision, 4000);
  const run = detail.data?.run ?? null;

  const refreshAll = () => {
    list.refresh();
    detail.refresh();
  };
  const { act, busy, error: actError } = useAction(endpoint, refreshAll);

  const bestVersion = useMemo(() => {
    if (!run) return null;
    if (run.bestVersionId) return run.versions.find((v) => v.id === run.bestVersionId) ?? null;
    return run.versions.find((v) => v.ok && !v.invalidatedBy) ?? null;
  }, [run]);

  const systemNames = useMemo(() => collectSystems(run?.versions), [run]);

  const inspectedVersion = sheet?.type === "version" && run ? run.versions.find((v) => v.id === sheet.id) ?? null : null;

  const verifiedCount = run ? run.versions.filter((v) => v.ok && !v.invalidatedBy).length : 0;
  const maxMargin = bestVersion ? bestVersion.marginPct : 0;
  const deltaVsBase = run ? run.bestScore - run.baselineScore : 0;
  const statusBadge = run ? STATUS_BADGE[run.status] ?? STATUS_BADGE.running : null;

  const filteredPosts = useMemo(() => {
    if (!run) return [];
    const posts = run.board ?? [];
    return boardFilter === "all" ? posts : posts.filter((p) => p.kind === boardFilter);
  }, [run, boardFilter]);

  const failure = actError || list.error || detail.error;

  return (
    <Pane full={full} close={sheet ? () => setSheet(null) : undefined}>
      <style>{honeCss}</style>
      <ContextBar
        back={back}
        picker={
          runs.length > 0 && (
            <Picker
              mono
              label="Hone run"
              value={activeRunId}
              items={runs}
              select={(id) => {
                setSelectedRunId(id);
                setFocusSeries(null);
                setSheet(null);
              }}
            />
          )
        }
        status={
          <>
            {statusBadge && <Pill color={statusBadge.tone}>{statusBadge.label}</Pill>}
            {run && (
              <div className="hn-seg" role="tablist" aria-label="Hone views">
                {[
                  { id: "frontier", label: "Frontier" },
                  { id: "board", label: `Board${run.board.length ? ` ${run.board.length}` : ""}` },
                  { id: "verifier", label: `Verifier v${run.verifier.version}` },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={screen === tab.id}
                    onClick={() => setScreen(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            )}
          </>
        }
      >
        {run && run.status === "running" && (
          <IconButton icon="pause" label="Pause Run" disabled={busy} onClick={() => act({ action: "pause", run: run.id })} />
        )}
        {run && ["paused", "stopped", "failed"].includes(run.status) && (
          <IconButton icon="play" label="Resume Run" disabled={busy} onClick={() => act({ action: "resume", run: run.id })} />
        )}
        {run && (run.status === "running" || run.status === "paused") && (
          <IconButton
            className="tv-icon hn-stop"
            icon="stop"
            label="Stop Run"
            disabled={busy}
            onClick={() => act({ action: "stop", run: run.id })}
          />
        )}
        <IconButton
          className="tv-icon hn-start"
          icon="plus"
          label="Start Hone Run"
          onClick={() => setSheet({ type: "start" })}
        />
      </ContextBar>

      {failure && <ErrorBar message={failure} />}

      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {!run ? (
            !failure && (
              <EmptyState>
                {!list.data ? "Loading…" : "No Hone optimization run yet."}
                {list.data && (
                  <button type="button" className="tv-primary" onClick={() => setSheet({ type: "start" })}>
                    Start Hone Run
                  </button>
                )}
              </EmptyState>
            )
          ) : (
            <div className="hn-page">
              <div className="hn-screen">
                {/* Single-row micro-visualized KPI strip */}
                <p className="tv-meta">
                  Round {run.round} of {run.settings.rounds} · {run.stage}
                </p>
                <div className="hn-strip">
                  <div className="hn-kpis">
                    <span className="hn-kpi">
                      Best <strong>{fmtScore(run.bestScore)}</strong>
                      {deltaVsBase > 0 && <span className="hn-kpi-delta">+{deltaVsBase.toFixed(2)}×</span>}
                    </span>
                    <span className="hn-kpi" title="Active / max parallel agents">
                      <span className="hn-slots" aria-hidden="true">
                        {Array.from({ length: Math.min(16, run.agents.max) }, (_, i) => (
                          <i key={i} data-on={i < run.agents.active} />
                        ))}
                      </span>
                      <strong>
                        {run.agents.active}/{run.agents.max}
                      </strong>{" "}
                      agents
                    </span>
                    <span className="hn-kpi" title="Peak physics error budget consumed">
                      <span className="hn-mini-track" aria-hidden="true">
                        <span
                          className="hn-mini-fill"
                          data-tone={marginTone(maxMargin, true)}
                          style={{ width: `${Math.min(100, maxMargin)}%` }}
                        />
                      </span>
                      <strong>{Math.round(maxMargin)}%</strong> margin
                    </span>
                    <span className="hn-kpi">
                      <strong>
                        {verifiedCount}/{run.versions.length}
                      </strong>{" "}
                      verified
                    </span>
                  </div>

                  {bestVersion && (
                    <button
                      type="button"
                      className="tv-primary"
                      disabled={busy || run.promotedVersionId === bestVersion.id}
                      onClick={() => act({ action: "promote", run: run.id, version: bestVersion.id })}
                    >
                      {run.promotedVersionId === bestVersion.id ? `Promoted ${bestVersion.id}` : `Promote ${bestVersion.id}`}
                    </button>
                  )}
                </div>

                {/* Screen 1: Frontier */}
                {screen === "frontier" && (
                  <>
                    <div className="hn-card">
                      <div className="hn-card-head">
                        <h3 className="hn-card-title">Speedup Frontier vs {run.verifier.oracle}</h3>
                        <span className="hn-card-sub">
                          Baseline {fmtScore(run.baselineScore)} · Protocol v{run.verifier.version}
                        </span>
                      </div>
                      <FrontierChart
                        run={run}
                        systemNames={systemNames}
                        focusSeries={focusSeries}
                        onFocusSeries={setFocusSeries}
                        selectedId={inspectedVersion?.id ?? null}
                        onSelect={(id) => setSheet({ type: "version", id })}
                      />
                    </div>

                    <div className="hn-grid-2">
                      <div className="hn-card">
                        <div className="hn-card-head">
                          <h3 className="hn-card-title">Benchmark Suite</h3>
                          {bestVersion && (
                            <button
                              type="button"
                              className="hn-link-btn"
                              onClick={() => setSheet({ type: "version", id: bestVersion.id })}
                            >
                              {bestVersion.id} ›
                            </button>
                          )}
                        </div>
                        {bestVersion?.systems?.length ? (
                          <div className="hn-bars">
                            {bestVersion.systems.map((sys) => {
                              const idx = Math.max(0, systemNames.indexOf(sys.name));
                              const maxRatio = Math.max(run.baselineScore, ...bestVersion.systems.map((s) => s.ratio), 1);
                              const active = focusSeries === sys.name;
                              const dim = focusSeries !== null && !active;
                              return (
                                <button
                                  key={sys.name}
                                  type="button"
                                  className={`hn-bar-row-btn ${seriesClass(idx)}`}
                                  data-active={active || undefined}
                                  data-dim={dim || undefined}
                                  onClick={() => setFocusSeries(active ? null : sys.name)}
                                >
                                  <div className="hn-bar-meta">
                                    <span className="hn-bar-name">
                                      {sys.name}
                                      {sys.atoms && <small>{sys.atoms}</small>}
                                    </span>
                                    <span className="hn-bar-val">
                                      {fmtScore(sys.ratio)}
                                      {sys.throughput && <small>{sys.throughput}</small>}
                                    </span>
                                  </div>
                                  <div className="hn-track">
                                    <div
                                      className="hn-fill hn-fill-series"
                                      style={{ width: `${Math.min(100, (sys.ratio / maxRatio) * 100)}%` }}
                                    />
                                  </div>
                                </button>
                              );
                            })}
                          </div>
                        ) : (
                          <div className="hn-empty-inline">No system scores reported yet.</div>
                        )}
                      </div>

                      <div className="hn-card">
                        <div className="hn-card-head">
                          <h3 className="hn-card-title">Physics &amp; Accuracy Margin</h3>
                          {bestVersion?.holdout && (
                            <span className="hn-card-sub">
                              Holdout {bestVersion.holdout.passed}/{bestVersion.holdout.total}
                            </span>
                          )}
                        </div>
                        {bestVersion?.checks?.length ? (
                          <div className="hn-bars">
                            {bestVersion.checks.map((chk) => (
                              <div key={chk.name} className="hn-bar-row">
                                <div className="hn-bar-meta">
                                  <span className="hn-bar-name">{chk.name}</span>
                                  <span className="hn-bar-val">
                                    {Math.round(chk.marginPct)}%
                                    {chk.detail && <small>{chk.detail}</small>}
                                  </span>
                                </div>
                                <div className="hn-track">
                                  <div
                                    className="hn-fill"
                                    data-tone={marginTone(chk.marginPct, chk.ok)}
                                    style={{ width: `${Math.min(100, chk.marginPct)}%` }}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="hn-empty-inline">No physics invariant checks reported yet.</div>
                        )}
                      </div>
                    </div>
                  </>
                )}

                {/* Screen 2: Shared Message Board */}
                {screen === "board" && (
                  <>
                    <div className="hn-board-bar">
                      <div className="hn-chips" role="group" aria-label="Filter board posts">
                        {BOARD_KINDS.map((k) => (
                          <button
                            key={k.id}
                            type="button"
                            className="hn-chip"
                            aria-pressed={boardFilter === k.id}
                            onClick={() => setBoardFilter(k.id)}
                          >
                            {k.label}
                          </button>
                        ))}
                      </div>
                      <button type="button" className="tv-primary" onClick={() => setSheet({ type: "board" })}>
                        Post Finding
                      </button>
                    </div>

                    <div className="hn-list">
                      {filteredPosts.length === 0 ? (
                        <div className="hn-empty-inline">No board posts match this filter yet.</div>
                      ) : (
                        filteredPosts.map((post) => {
                          const meta = kindMeta(post.kind);
                          return (
                            <article key={post.id} className="hn-post">
                              <div className="hn-post-head">
                                <span className="hn-post-left">
                                  <Pill color={meta.tone}>{meta.label}</Pill>
                                  {post.version && (
                                    <button
                                      type="button"
                                      className="hn-ver-btn"
                                      onClick={() => setSheet({ type: "version", id: post.version })}
                                    >
                                      {post.version}
                                    </button>
                                  )}
                                  <span>{post.agent}</span>
                                </span>
                                <span className="tv-mono">{fmtHours(post.hours)}</span>
                              </div>
                              <p className="hn-post-text">{post.text}</p>
                            </article>
                          );
                        })
                      )}
                    </div>
                  </>
                )}

                {/* Screen 3: Immutable External Verifier */}
                {screen === "verifier" && (
                  <>
                    <div className="hn-card">
                      <div className="hn-card-head">
                        <h3 className="hn-card-title">Locked Verifier Protocol</h3>
                        <button type="button" className="hn-link-btn" onClick={() => setSheet({ type: "verifier" })}>
                          Tighten Protocol ›
                        </button>
                      </div>
                      <div className="hn-kv-list">
                        <div className="hn-kv">
                          <span className="hn-kv-k">Version</span>
                          <span className="hn-kv-v tv-mono">v{run.verifier.version}</span>
                        </div>
                        <div className="hn-kv">
                          <span className="hn-kv-k">Digest</span>
                          <span className="hn-kv-v tv-mono">{run.verifier.digest.slice(0, 19)}</span>
                        </div>
                        <div className="hn-kv">
                          <span className="hn-kv-k">Compute target</span>
                          <span className="hn-kv-v">{run.verifier.device}</span>
                        </div>
                        <div className="hn-kv">
                          <span className="hn-kv-k">Reference oracle</span>
                          <span className="hn-kv-v">{run.verifier.oracle}</span>
                        </div>
                        {run.verifier.command && (
                          <div className="hn-kv">
                            <span className="hn-kv-k">Command</span>
                            <span className="hn-kv-v tv-mono">{run.verifier.command}</span>
                          </div>
                        )}
                        {run.verifier.holdoutScope && (
                          <div className="hn-kv">
                            <span className="hn-kv-k">Undisclosed holdout</span>
                            <span className="hn-kv-v">{run.verifier.holdoutScope}</span>
                          </div>
                        )}
                        {run.verifier.changelog && (
                          <div className="hn-kv">
                            <span className="hn-kv-k">Changelog</span>
                            <span className="hn-kv-v">{run.verifier.changelog}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {run.verifier.invariants?.length > 0 && (
                      <div className="hn-card">
                        <div className="hn-card-head">
                          <h3 className="hn-card-title">Physics Invariants</h3>
                          <span className="hn-card-sub">{run.verifier.invariants.length} checks</span>
                        </div>
                        <div className="hn-kv-list">
                          {run.verifier.invariants.map((inv) => (
                            <div key={inv.name} className="hn-kv">
                              <span className="hn-kv-k">{inv.name}</span>
                              <span className="hn-kv-v tv-mono">{inv.limit}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </CanvasRegion>

        {sheet?.type === "start" && list.data && (
          <StartSheet
            data={list.data}
            sessionId={sessionId}
            close={() => setSheet(null)}
            select={(id) => setSelectedRunId(id)}
            refresh={refreshAll}
          />
        )}
        {sheet?.type === "board" && run && (
          <PostBoardSheet run={run} close={() => setSheet(null)} refresh={refreshAll} />
        )}
        {sheet?.type === "verifier" && run && (
          <TightenVerifierSheet run={run} close={() => setSheet(null)} refresh={refreshAll} />
        )}
        {inspectedVersion && run && (
          <VersionSheet
            run={run}
            version={inspectedVersion}
            close={() => setSheet(null)}
            onSelectVersion={(id) => setSheet({ type: "version", id })}
            onPromote={(version) => act({ action: "promote", run: run.id, version })}
            busy={busy}
          />
        )}
      </div>
    </Pane>
  );
}
