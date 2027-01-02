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

const fmtSpeed = (n) => `${Number(n ?? 0).toFixed(n < 1 ? 3 : 2)}×`;
const fmtChange = (x) => `${x < 0 ? "−" : "+"}${Math.abs(x * 100).toFixed(1)}%`;

/** What an agent tries, from its name ("r1-2-pair-parameters"). */
const plain = (agent) => agent.replace(/^r\d+-\d+-/, "").replaceAll("-", " ");
const nameOf = ({ author }) => (author === "baseline" ? "Start" : plain(author));
const whoOf = (agent) => (agent.startsWith("scout-") ? "scout" : agent.startsWith("review-") ? `review: ${plain(agent.slice(7))}` : plain(agent));
const timeOf = (at) => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

const changeFrom = (version, { name, ratio }) => {
  const before = version.systems.find((sys) => sys.name === name);
  return before && fmtChange(ratio / before.ratio - 1);
};

function Sheet({ title, meta, close, children }) {
  return (
    <aside tabIndex={-1} className="tv-inspector hn-sheet" aria-label={title}>
      <header className="tv-head">
        <h2 className="tv-title">{title}</h2>
        <span className="tv-grow" />
        <IconButton icon="close" label="Close" onClick={close} />
      </header>
      <div className="tv-scroll" key={title}>
        {meta && <div className="tv-section tv-meta">{meta}</div>}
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
        model: val("model") || undefined,
      },
      (res) => {
        if (res?.runId) select(res.runId);
        close();
      },
    );
  }
  const providerList = [...new Set([data.provider, ...(data.providers ?? [])].filter(Boolean))];
  return (
    <Sheet title="Start Hone Run" close={close}>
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
            <div className="hn-form-row">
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
              <label>
                Model (optional)
                <Field name="model" />
              </label>
            </div>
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
    <Sheet title="Stricter verifier" meta={run.target} close={close}>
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
  const isPromoted = run.promotedVersionId === version.id;
  const from = run.versions.find((v) => v.id === version.parents[0]);
  const refusals = run.board.filter((post) => post.agent === version.author && post.kind === "bottleneck");
  const maxRatio = Math.max(...version.systems.map((s) => s.ratio), 1);
  return (
    <Sheet
      title={nameOf(version)}
      close={close}
    >
      {(version.invalidatedBy || !version.ok) && (
        <Section>
          <Pill color="failed">{version.ok ? "Refused by the stricter verifier" : "Refused"}</Pill>
        </Section>
      )}

      {version.systems?.length > 0 && (
        <Section label={`Speed vs ${run.verifier.oracle}`}>
          <div className="hn-bars">
            {version.systems.map((sys) => (
              <div key={sys.name} className="hn-bar-row">
                <div className="hn-bar-meta">
                  <span className="hn-bar-name">
                    {sys.name}
                    {sys.atoms && <small>{sys.atoms}</small>}
                  </span>
                  <span className="hn-bar-val">
                    {fmtSpeed(sys.ratio)}
                    {from && <small>{changeFrom(from, sys)}</small>}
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

      <Section label="Change">
        <strong>{version.title}</strong>
        {version.note && <p style={{ margin: "6px 0 0" }}>{version.note}</p>}
      </Section>

      {from && (
        <Section label="Started from">
          <button type="button" className="hn-link-btn" onClick={() => onSelectVersion(from.id)}>
            {nameOf(from)}
          </button>
        </Section>
      )}

      {version.scope && (
        <Section label="Scope">
          <p>{version.scope}</p>
        </Section>
      )}

      {version.review && (
        <Section label="Review">
          <p>{version.review}</p>
        </Section>
      )}

      {refusals.length > 0 && (
        <Section label="Refused before">
          {refusals.map((post) => (
            <p key={post.id}>{post.text}</p>
          ))}
        </Section>
      )}

      {version.ok && !version.invalidatedBy && !isPromoted && (
        <Section>
          <button type="button" className="tv-primary" disabled={busy} onClick={() => onPromote(version.id)}>
            Promote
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

const seriesOf = (index) => `hn-s${index % 6}`;

/**
 * Every system over the rounds. A line goes from the version an agent started from to its own, in the colour of its
 * system: solid if the best version is built on it, dashed if it was not taken.
 */
function SpeedChart({ run, selectedId, onSelect }) {
  const [hover, setHover] = useState(null);
  const [W, setWidth] = useState(960);
  const wrap = useRef(null);

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(280, Math.round(entry.contentRect.width))));
    observer.observe(wrap.current);
    return () => observer.disconnect();
  }, []);

  const geom = useMemo(() => {
    const H = 420;
    const pad = { top: 16, right: 30, bottom: 26, left: 48 };
    const { versions } = run;
    const rounds = Math.max(1, run.round);
    const ratios = versions.flatMap((v) => v.systems.map(({ ratio }) => ratio));
    const low = Math.min(...ratios);
    const high = Math.max(...ratios);
    const room = Math.max((high - low) * 0.08, high * 0.02);
    const [lo, hi] = [Math.max(0, low - room), high + room];
    const xOf = (round) => pad.left + (round / rounds) * (W - pad.left - pad.right);
    const yOf = (ratio) => H - pad.bottom - ((ratio - lo) / (hi - lo)) * (H - pad.top - pad.bottom);

    const byId = new Map(versions.map((v) => [v.id, v]));
    const taken = new Set();
    for (let v = byId.get(run.bestVersionId); v && !taken.has(v.id); v = byId.get(v.parents[0])) taken.add(v.id);

    const names = [...new Set(versions.flatMap((v) => v.systems.map(({ name }) => name)))];
    const points = versions.flatMap((v) =>
      v.systems.map((sys) => ({
        key: `${v.id} ${sys.name}`,
        v,
        sys,
        color: seriesOf(names.indexOf(sys.name)),
        x: xOf(v.round),
        y: yOf(sys.ratio),
        taken: taken.has(v.id),
        refused: !v.ok || Boolean(v.invalidatedBy),
      })),
    );
    const at = new Map(points.map((p) => [p.key, p]));
    const lines = points.flatMap((to) => {
      const from = at.get(`${to.v.parents[0]} ${to.sys.name}`);
      return from ? [{ ...to, from }] : [];
    });
    const y = ticksOf(lo, hi, 6);
    const over = (a, b) => a.taken - b.taken;
    return {
      H,
      pad,
      names,
      points: points.toSorted(over),
      lines: lines.toSorted(over),
      yTicks: y.ticks.map((ratio) => ({ y: yOf(ratio), label: `${ratio.toFixed(Math.max(0, -Math.floor(Math.log10(y.step) + 1e-9)))}×` })),
      xTicks: Array.from({ length: rounds + 1 }, (_, round) => ({ x: xOf(round), label: round === 0 ? "Start" : `Round ${round}` })),
    };
  }, [run, W]);

  const from = hover && run.versions.find((v) => v.id === hover.v.parents[0]);

  return (
    <>
      <div className="hn-legend">
        {geom.names.map((name, index) => (
          <span key={name} className={seriesOf(index)}>
            {name}
          </span>
        ))}
      </div>
      <div ref={wrap} className="hn-chart-wrap" onMouseLeave={() => setHover(null)}>
        <svg className="hn-chart-svg" viewBox={`0 0 ${W} ${geom.H}`} role="img" aria-label={`Speed against ${run.verifier.oracle} in each round`}>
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
            <line key={l.key} className={`hn-line ${l.color}`} data-taken={l.taken || undefined} x1={l.from.x} y1={l.from.y} x2={l.x} y2={l.y} />
          ))}
          {geom.points.map((p) => (
            <g key={p.key} className={`hn-dot ${p.color}`} onMouseEnter={() => setHover(p)} onClick={() => { setHover(null); onSelect(p.v.id); }}>
              <circle className="hn-dot-hit" cx={p.x} cy={p.y} r={10} />
              {selectedId === p.v.id && <circle className="hn-dot-sel" cx={p.x} cy={p.y} r={8.5} />}
              {p.refused ? (
                <path className="hn-dot-fail" d={`M ${p.x - 4} ${p.y - 4} l 8 8 m 0 -8 l -8 8`} />
              ) : (
                <circle className="hn-dot-ok" data-taken={p.taken || undefined} cx={p.x} cy={p.y} r={4.5} />
              )}
            </g>
          ))}
        </svg>

        {hover && (
          <div
            className="hn-tooltip"
            data-below={hover.y < geom.H / 2 || undefined}
            style={{ left: `${Math.min(88, Math.max(12, (hover.x / W) * 100))}%`, top: `${hover.y}px` }}
          >
            <div className="hn-tooltip-top">
              <strong>{hover.sys.name}</strong>
              <span className="tv-mono">
                {fmtSpeed(hover.sys.ratio)}
                {from && ` ${changeFrom(from, hover.sys)}`}
              </span>
            </div>
            <div className="hn-tooltip-title">{nameOf(hover.v)}</div>
          </div>
        )}
      </div>
    </>
  );
}

/** Each stage of a step, the largest loss first. */
function Stages({ profile, losses, oracle }) {
  const { systems } = profile;
  const cells = (of) =>
    systems.map((sys) => {
      const { ours, reference } = of(sys) ?? { ours: 0, reference: 0 };
      return (
        <td key={sys.name} data-lost={ours > reference || undefined}>
          <b>{ours.toFixed(0)}</b> / {reference.toFixed(0)}
        </td>
      );
    });
  return (
    <div className="hn-card hn-stages">
      <table>
        <thead>
          <tr>
            <th>µs per step, ours / {oracle}</th>
            {systems.map(({ name }) => (
              <th key={name}>{name}</th>
            ))}
            <th>Lost</th>
          </tr>
        </thead>
        <tbody>
          {losses.map(({ name, loss }) => (
            <tr key={name}>
              <th>{name}</th>
              {cells(({ stages }) => stages.find((stage) => stage.name === name))}
              <td>{loss > 0 ? `${(loss * 100).toFixed(0)}%` : "–"}</td>
            </tr>
          ))}
          <tr>
            <th>Whole step</th>
            {cells(({ step }) => step)}
            <td />
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function WorkLog({ lines }) {
  return (
    <div className="hn-card hn-log" role="log" aria-label="What the agents do">
      {lines.map((line, i) => (
        <div key={`${line.at} ${i}`} className="hn-log-line">
          <span className="tv-mono tv-meta">{timeOf(line.at)}</span>
          <b>{whoOf(line.agent)}</b>
          <span>{line.text}</span>
        </div>
      ))}
    </div>
  );
}

export default function View({ sessionId, revision, tabActions, full, toggle, back, chat }) {
  const [selectedRunId, setSelectedRunId] = useState(null);
  const [screen, setScreen] = useState("speed");
  const [sheet, setSheet] = useState(null); // null | { type: "start" | "version" | "verifier", id?: string }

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

  const statusBadge = run ? STATUS_BADGE[run.status] ?? STATUS_BADGE.running : null;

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
                  { id: "speed", label: "Speed" },
                  { id: "verifier", label: "Verifier" },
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
                      Best <strong>{bestVersion ? nameOf(bestVersion) : "none yet"}</strong>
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
                  </div>

                  {bestVersion && (
                    <button
                      type="button"
                      className="tv-primary"
                      disabled={busy || run.promotedVersionId === bestVersion.id}
                      onClick={() => act({ action: "promote", run: run.id, version: bestVersion.id })}
                    >
                      {run.promotedVersionId === bestVersion.id ? "Promoted" : "Promote"}
                    </button>
                  )}
                </div>

                {screen === "speed" &&
                  (run.versions.length === 0 ? (
                    <div className="hn-empty-inline">No version judged yet.</div>
                  ) : (
                    <div className="hn-card">
                      <SpeedChart run={run} selectedId={inspectedVersion?.id ?? null} onSelect={(id) => setSheet({ type: "version", id })} />
                    </div>
                  ))}

                {screen === "speed" && detail.data.profile && <Stages profile={detail.data.profile} losses={detail.data.losses} oracle={run.verifier.oracle} />}

                {screen === "speed" && detail.data.log.length > 0 && <WorkLog lines={detail.data.log} />}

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
