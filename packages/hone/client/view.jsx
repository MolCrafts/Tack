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

const { useEffect, useMemo, useRef, useState } = React;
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
];

const kindMeta = (kind) => BOARD_KINDS.find((k) => k.id === kind) ?? { label: kind, tone: "neutral" };
const marginTone = (pct, ok = true) => (!ok || pct >= 95 ? "danger" : pct >= 70 ? "warning" : "success");
const fmtScore = (n) => `${Number(n ?? 0).toFixed(n < 1 ? 3 : 2)}×`;
const fmtHours = (h) => `+${Number(h ?? 0).toFixed(1)}h`;
const fmtChange = (x) => `${x < 0 ? "−" : "+"}${Math.abs(x * 100).toFixed(1)}%`;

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
          {version.scope && (
            <div className="hn-kv">
              <span className="hn-kv-k">Scope</span>
              <span className="hn-kv-v">{version.scope}</span>
            </div>
          )}
          {version.review && (
            <div className="hn-kv">
              <span className="hn-kv-k">Review</span>
              <span className="hn-kv-v">{version.review}</span>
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

/** Round steps (1, 2 or 5 times a power of ten) that cover [lo, hi] in about `n` ticks. */
function ticksOf(lo, hi, n) {
  const raw = (hi - lo) / n;
  const unit = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * unit).find((s) => s >= raw);
  const ticks = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) ticks.push(i * step);
  return { step, ticks };
}

/** One line for each agent: from the version it started from to its own, at the time that one was judged. */
function CandidateChart({ run, selectedId, onSelect }) {
  const [hover, setHover] = useState(null);
  const [W, setWidth] = useState(720);
  const wrap = useRef(null);
  const { versions } = run;
  const empty = versions.length === 0;

  useEffect(() => {
    if (!wrap.current) return undefined;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(280, Math.round(entry.contentRect.width))));
    observer.observe(wrap.current);
    return () => observer.disconnect();
  }, [empty]);

  const geom = useMemo(() => {
    const H = 236;
    const pad = { top: 20, right: 22, bottom: 26, left: 48 };
    const minutesOf = (v) => Math.max(0, Date.parse(v.at) - Date.parse(run.startedAt)) / 60_000;
    const end = Math.max(10, ...versions.map(minutesOf));
    const inHours = end > 120;
    const scores = versions.map((v) => v.score).filter((score) => score > 0);
    const low = Math.min(...scores, run.baselineScore);
    const high = Math.max(...scores, run.baselineScore);
    const room = Math.max((high - low) * 0.12, high * 0.02);
    const [lo, hi] = [Math.max(0, low - room), high + room];
    const xOf = (minutes) => pad.left + (minutes / end) * (W - pad.left - pad.right);
    const yOf = (score) => H - pad.bottom - ((Math.max(lo, score) - lo) / (hi - lo)) * (H - pad.top - pad.bottom);

    // The best version and all that it was built on.
    const byId = new Map(versions.map((v) => [v.id, v]));
    const lineage = new Set();
    for (let v = byId.get(run.bestVersionId); v && !lineage.has(v.id); v = byId.get(v.parents[0])) lineage.add(v.id);

    const points = versions.map((v) => ({ v, x: xOf(minutesOf(v)), y: yOf(v.score), best: lineage.has(v.id), rejected: !v.ok || Boolean(v.invalidatedBy) }));
    const at = new Map(points.map((p) => [p.v.id, p]));
    const lines = points.flatMap((to) => {
      const from = at.get(to.v.parents[0]);
      return from ? [{ id: to.v.id, from, to, best: to.best }] : [];
    });

    const y = ticksOf(lo, hi, 4);
    const x = ticksOf(0, inHours ? end / 60 : end, 5);
    return {
      H,
      pad,
      points,
      // The best route is drawn over the others.
      lines: lines.toSorted((a, b) => a.best - b.best),
      yTicks: y.ticks.map((score) => ({ y: yOf(score), label: `${score.toFixed(Math.max(0, -Math.floor(Math.log10(y.step) + 1e-9)))}×` })),
      xTicks: x.ticks.map((time) => ({ x: xOf(inHours ? time * 60 : time), label: `${Number(time.toFixed(1))} ${inHours ? "h" : "min"}` })),
    };
  }, [run, W]);

  if (empty) return <div className="hn-empty-inline">No version judged yet.</div>;

  const from = hover && versions.find((v) => v.id === hover.v.parents[0]);

  return (
    <div ref={wrap} className="hn-chart-wrap" onMouseLeave={() => setHover(null)}>
      <svg className="hn-chart-svg" viewBox={`0 0 ${W} ${geom.H}`} role="img" aria-label="Score of each agent's version over time">
        {geom.yTicks.map((t) => (
          <g key={t.label}>
            <line className="hn-grid-line" x1={geom.pad.left} y1={t.y} x2={W - geom.pad.right} y2={t.y} />
            <text className="hn-axis-text" x={geom.pad.left - 6} y={t.y + 3} textAnchor="end">
              {t.label}
            </text>
          </g>
        ))}
        {geom.xTicks.map((t) => (
          <text key={t.label} className="hn-axis-text" x={t.x} y={geom.H - 6} textAnchor="middle">
            {t.label}
          </text>
        ))}
        {geom.lines.map((l) => (
          <line key={l.id} className="hn-line" data-best={l.best || undefined} x1={l.from.x} y1={l.from.y} x2={l.to.x} y2={l.to.y} />
        ))}
        {geom.points.map((p) => (
          <g
            key={p.v.id}
            className="hn-dot"
            onMouseEnter={() => setHover({ v: p.v, left: (p.x / W) * 100, top: (p.y / geom.H) * 100 })}
            onClick={() => onSelect(p.v.id)}
          >
            <circle className="hn-dot-hit" cx={p.x} cy={p.y} r={12} />
            {selectedId === p.v.id && <circle className="hn-dot-sel" cx={p.x} cy={p.y} r={8.5} />}
            {p.rejected ? (
              <path className="hn-dot-fail" d={`M ${p.x - 4} ${p.y - 4} l 8 8 m 0 -8 l -8 8`} />
            ) : (
              <circle className="hn-dot-ok" data-best={p.best || undefined} cx={p.x} cy={p.y} r={4.5} />
            )}
            <text className="hn-axis-text" x={p.x} y={p.y - 9} textAnchor="middle">
              {p.v.id}
            </text>
          </g>
        ))}
      </svg>

      {hover && (
        <div
          className="hn-tooltip"
          data-below={hover.top < 55 || undefined}
          style={{ left: `${Math.min(82, Math.max(18, hover.left))}%`, top: `${hover.top}%` }}
        >
          <div className="hn-tooltip-top">
            <strong className="tv-mono">{hover.v.id}</strong>
            <span className="tv-mono">
              {fmtScore(hover.v.score)}
              {from && hover.v.score > 0 && ` · ${fmtChange(hover.v.score / from.score - 1)} on ${from.id}`}
            </span>
          </div>
          <div className="hn-tooltip-title">{hover.v.author}</div>
          <div className="hn-tooltip-sys">
            {hover.v.systems.map((sys) => (
              <div key={sys.name} className="hn-tooltip-row">
                <span className="hn-tooltip-name">{sys.name}</span>
                <span className="tv-mono">{fmtScore(sys.ratio)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function View({ sessionId, revision, tabActions, full, toggle, back, chat }) {
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [screen, setScreen] = useState("frontier");
  const [boardFilter, setBoardFilter] = useState("all");
  const [sheet, setSheet] = useState(null); // null | { type: "start" | "version" | "board" | "verifier", id?: string }

  const listUrl = query(endpoint, !back && sessionId ? { session: sessionId } : null);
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
                {run.status === "failed" && <ErrorBar message={run.stage} />}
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
                        <h3 className="hn-card-title">Each agent's version vs {run.verifier.oracle}</h3>
                        <span className="hn-card-sub">
                          Baseline {fmtScore(run.baselineScore)} · Protocol v{run.verifier.version}
                        </span>
                      </div>
                      <CandidateChart
                        run={run}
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
                              const maxRatio = Math.max(run.baselineScore, ...bestVersion.systems.map((s) => s.ratio), 1);
                              return (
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
                                    <div
                                      className="hn-fill"
                                      style={{ width: `${Math.min(100, (sys.ratio / maxRatio) * 100)}%` }}
                                    />
                                  </div>
                                </div>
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
