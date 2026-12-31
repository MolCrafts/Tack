import { Band, ContextBar, EmptyState, ErrorBar, IconButton, Pane, Picker, Tabs } from "../../../scripts/plugin-viewers/parts.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { read, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration, query } from "../../../scripts/plugin-viewers/format.ts";
import { clusters, ribbon, stacked, times, wayBack, wayWidth } from "./layout.ts";
import css from "./view.css";
const { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } = React;

const endpoint = "api/tack/footage";
const VIEWS = { Swarm: "swarm", Calls: "calls", "One agent": "one" };
const count = (n) => n.toLocaleString("en");
const clock = (t, long) =>
  new Date(t).toLocaleString("en-GB", {
    ...(long && { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  });

/** The size of an element, as it changes. */
function useSize() {
  const ref = useRef(null);
  const [size, set] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    const measure = () => set({ width: el.clientWidth, height: el.clientHeight });
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    measure();
    return () => seen.disconnect();
  }, []);
  return [ref, size];
}

function Times({ from, to, x, width, y }) {
  const long = to - from > 20 * 3600000;
  const seconds = to - from < 180000;
  return times(from, to, Math.max(2, Math.floor(width / (long ? 130 : 90)))).map((t) => {
    const at = x + ((t - from) / (to - from)) * width;
    return (
      <text key={t} x={at} y={y} className="fg-note" textAnchor={at < x + 24 ? "start" : at > x + width - 24 ? "end" : "middle"}>
        {seconds ? new Date(t).toLocaleTimeString("en-GB") : clock(t, long)}
      </text>
    );
  });
}

function Key({ groups }) {
  const kinds = new Set(groups.filter((g) => g.over.length).map((g) => g.kind));
  const shown = [
    [groups.some((g) => g.working.length), "working", "working"],
    [groups.some((g) => g.waiting.length), "waiting", "waiting for its next step"],
    [kinds.has("landed"), "landed", groups.find((g) => g.kind === "landed")?.name.toLowerCase()],
    [kinds.has("handed"), "handed", "handed to a person"],
    [kinds.has("unfinished"), "unfinished", "unfinished"],
    [kinds.has("failed"), "failed", groups.find((g) => g.kind === "failed")?.name.toLowerCase()],
  ].filter(([on]) => on);
  return (
    <div className="fg-key">
      {shown.map(([, tone, label]) => (
        <span key={tone}>
          <i data-tone={tone} />
          {label}
        </span>
      ))}
    </div>
  );
}

const RIVER = 150;
function River({ river, places, busy, width }) {
  const [at, hover] = useState(null);
  const n = river.steps[0]?.busy.length ?? 0;
  if (!n || river.to - river.from < 1000) return null;
  const totals = Array.from({ length: n }, (_, i) => river.steps.reduce((sum, s) => sum + s.busy[i], 0));
  const top = Math.max(places ?? 0, ...totals, 1);
  const x = (i) => (i / (n - 1)) * width,
    y = (v) => 26 + (RIVER - 50) * (1 - v / top);
  const base = Array(n).fill(0);
  const shade = (k) =>
    `color-mix(in srgb, var(--tack-partial-border) ${Math.round(100 - (72 * k) / Math.max(1, river.steps.length - 1))}%, var(--tack-canvas))`;
  const areas = river.steps.map((step, k) => {
    const low = base.map((v, i) => `${x(i).toFixed(1)} ${y(v).toFixed(1)}`).reverse();
    step.busy.forEach((v, i) => (base[i] += v));
    const high = base.map((v, i) => `${x(i).toFixed(1)} ${y(v).toFixed(1)}`);
    return <path key={step.name} d={`M${high.join("L")}L${low.join("L")}Z`} fill={shade(k)} stroke="var(--tack-canvas)" />;
  });
  const slice = at === null ? null : Math.min(n - 1, Math.max(0, Math.round((at / width) * (n - 1))));
  const said =
    slice === null
      ? `${count(busy)} busy now${places ? ` of ${count(places)} places` : ""}`
      : `${clock(river.from + ((river.to - river.from) * slice) / (n - 1))}: ${Math.round(totals[slice])} busy`;
  return (
    <section className="fg-river">
      <div className="fg-key">
        <b>{said}</b>
        {river.steps.map((step, k) => (
          <span key={step.name}>
            <i className="fg-square" style={{ background: shade(k) }} />
            {step.name}
            {slice !== null && " " + Math.round(step.busy[slice] * 10) / 10}
          </span>
        ))}
      </div>
      <svg
        width={width}
        height={RIVER}
        role="img"
        aria-label={`Agents busy over time, ${busy} now`}
        onPointerMove={(e) => hover(e.nativeEvent.offsetX)}
        onPointerLeave={() => hover(null)}
      >
        {areas}
        {places > 0 && (
          <>
            <path d={`M0 ${y(places)}H${width}`} className="fg-limit" />
            <text x={0} y={y(places) - 7} className="fg-note">
              {count(places)} places
            </text>
          </>
        )}
        {slice !== null && <path d={`M${x(slice)} 20V${RIVER - 24}`} className="fg-cursor" />}
        <Times from={river.from} to={river.to} x={0} width={width} y={RIVER - 6} />
      </svg>
    </section>
  );
}

/** One dot for each agent, or the item it works for, in the step it is at. */
function Swarm({ swarm, width, height, open }) {
  const [card, show] = useState(null);
  const [at, point] = useState(null);
  const box = useRef(null);
  const flat = width >= 760;
  const { groups, passed, back } = swarm;
  const lift = back.length ? 64 : 12;
  const breadth = flat ? Math.max(150, Math.min(420, height - RIVER - 260 - lift)) : 170;
  const length = flat ? width : Math.max(groups.length * 96, Math.min(1400, height - RIVER - 180));
  const { row, gap, deep } = useMemo(() => clusters(groups, length, breadth, flat ? 92 : 64), [groups, length, breadth, flat]);
  const side = flat ? lift : Math.max(12, back.length ? 56 : 12);
  const xy = (along, across) => (flat ? [along, across + side] : [across + side, along]);
  const place = (along, across) => {
    const [x, y] = xy(along, across);
    return x.toFixed(1) + " " + y.toFixed(1);
  };
  const labels = side + deep + 24;
  const w = width,
    h = flat ? labels + 46 : length + 8;
  const most = Math.max(...passed, 1);
  const dots = useMemo(() => row.flatMap((c) => c.dots), [row]);
  const paths = {};
  for (const dot of dots) paths[dot.tone] = (paths[dot.tone] ?? "") + `M${place(dot.along, dot.across)}h0`;
  const chosen = at === null ? undefined : dots.find((dot) => dot.id === at);

  useEffect(() => {
    if (at === null) return show(null);
    const asked = new AbortController();
    read(query(endpoint, { view: "card", id: String(at) }), asked.signal).then(show, () => {});
    return () => asked.abort();
  }, [at, swarm]);

  function nearest(e) {
    const { left, top } = box.current.getBoundingClientRect();
    const [px, py] = [e.clientX - left, e.clientY - top];
    let best,
      least = 14 ** 2;
    for (const dot of dots) {
      const [x, y] = xy(dot.along, dot.across);
      const d = (x - px) ** 2 + (y - py) ** 2;
      if (d < least) [best, least] = [dot.id, d];
    }
    return best;
  }
  const [cx, cy] = chosen ? xy(chosen.along, chosen.across) : [0, 0];
  return (
    <div className="fg-swarm" ref={box}>
      <svg
        width={w}
        height={h}
        role="img"
        aria-label={swarm.headline}
        style={{ cursor: at === null ? undefined : "pointer" }}
        onPointerMove={(e) => {
          const id = nearest(e);
          if (id !== undefined) point(id);
        }}
        onClick={(e) => {
          const id = nearest(e);
          if (id === undefined) point(null);
          else open(id);
        }}
      >
        {row.slice(0, -1).map((cluster, i) => {
          const next = row[i + 1];
          if (next.group.kind !== "step" && next.group.kind !== "landed") return null;
          if (!passed[i]) return null;
          const wide = wayWidth(passed[i], most, deep);
          const lanes = Math.max(1, Math.floor(wide / 9));
          const [a, b] = [cluster.along + cluster.radius + 6, next.along - next.radius - 6];
          return (
            <g key={cluster.group.name}>
              <path d={ribbon(cluster, next, wide, place)} className="fg-way" />
              {swarm.busy > 0 &&
                b - a > 16 &&
                Array.from({ length: lanes }, (_, k) => {
                  const y = deep / 2 - wide / 2 + ((k + 0.5) * wide) / lanes;
                  return <path key={k} d={`M${place(a, y)}L${place(b, y)}`} className="fg-moving" style={{ animationDelay: `-${k * 0.7}s` }} />;
                })}
            </g>
          );
        })}
        {row.map((c) => {
          const [x, y] = xy(c.along, c.across);
          return <circle key={c.group.name} cx={x} cy={y} r={c.radius + 5} fill="var(--tack-canvas)" />;
        })}
        {back.map((b, i) => (
          <path
            key={b.from + "," + b.to}
            d={wayBack(row[b.from], row[b.to], (flat ? 26 : 18) + i * (flat ? 13 : 8), place)}
            className="fg-back"
          />
        ))}
        {Object.entries(paths).map(([tone, d]) => (
          <path key={tone} d={d} className="fg-dots" data-tone={tone} strokeWidth={gap * 1.38} />
        ))}
        {chosen && <circle cx={cx} cy={cy} r={gap * 0.7 + 4} className="fg-ring" />}
        {row.map(({ group, along, across, radius, dots: groupDots }) => {
          const { name, working, waiting, over } = group;
          const [x, y] = flat ? [along, labels] : [side + deep + 20, along - 6];
          const anchor = flat ? "middle" : "start";
          const slow = waiting.length > working.length && waiting.length > 1;
          const lead = groupDots[0]?.id;
          const lines = over.length
            ? [[count(over.length)]]
            : [
                // Nobody works any more when the run is over.
                ...(swarm.busy > 0 || working.length ? [[count(working.length) + " working"]] : []),
                ...(waiting.length ? [[count(waiting.length) + " waiting", slow]] : []),
              ];
          return (
            <g
              key={name}
              textAnchor={anchor}
              className="fg-cluster"
              {...(lead !== undefined && {
                role: "button",
                tabIndex: 0,
                "aria-label": `${name}: ${lines.map(([text]) => text).join(", ")}`,
                onFocus: () => point(lead),
                onKeyDown: (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    open(lead);
                  }
                },
              })}
            >
              {!working.length && !waiting.length && !over.length && (
                <circle cx={xy(along, across)[0]} cy={xy(along, across)[1]} r={Math.max(3, radius * 0.6)} className="fg-none" />
              )}
              <text x={x} y={y} className="fg-name">
                {name}
              </text>
              {lines.map(([text, warn], i) => (
                <text key={i} x={x} y={y + 18 + i * 17} className="fg-note" data-slow={warn}>
                  {text}
                </text>
              ))}
            </g>
          );
        })}
      </svg>
      {chosen && card?.id && (
        <div
          className="fg-card"
          style={{
            left: Math.max(0, Math.min(w - 260, cx - 130)),
            ...(cy > 130 ? { bottom: h - cy + 14 } : { top: cy + 14 }),
          }}
        >
          <div className="tv-row">
            <b className="tv-clip">{card.name}</b>
            <span className="tv-grow" />
            <span className="fg-standing" data-tone={card.tone}>
              {card.standing}
            </span>
          </div>
          {card.detail && <div className="tv-meta">{card.detail}</div>}
          <button type="button" onClick={() => open(card.id)}>
            See everything it called
          </button>
        </div>
      )}
    </div>
  );
}

/** Every call is one line: a row for each plugin and for what happens inside agents. */
function Calls({ calls, width }) {
  const narrow = width < 640;
  const left = narrow ? 104 : 170,
    numbers = narrow ? 92 : 170,
    tall = narrow ? 46 : 56;
  const wide = Math.max(80, width - left - numbers);
  const x = (slice) => left + ((slice + 0.5) / calls.slices) * wide;
  const right = left + wide;
  return (
    <svg width={width} height={calls.tracks.length * tall + 52} role="img" aria-label={calls.headline}>
      <text x={right + numbers * 0.52} y={14} className="fg-note" textAnchor="end">
        calls
      </text>
      <text x={width} y={14} className="fg-note" textAnchor="end">
        failed
      </text>
      {calls.tracks.map((track, i) => {
        const y = 24 + i * tall,
          mid = y + tall / 2 - 4;
        const lines = [[], [], []];
        let bad = "";
        for (const [slice, n, failed] of track.ticks) {
          lines[n > 8 ? 2 : n > 2 ? 1 : 0].push(`M${x(slice).toFixed(1)} ${y + 4}v${tall - 16}`);
          // As much of the line as failed, from below.
          if (failed) bad += `M${x(slice).toFixed(1)} ${y + tall - 12}v${-Math.max(4, ((tall - 16) * failed) / n).toFixed(1)}`;
        }
        return (
          <g key={track.id} data-track={track.id}>
            <text x={0} y={mid} className="fg-name" data-off={!track.calls}>
              {track.label}
            </text>
            <text x={0} y={mid + 16} className="fg-note">
              {track.where}
            </text>
            {track.calls ? (
              <>
                {lines.map((d, k) => d.length > 0 && <path key={k} d={d.join("")} className="fg-call" opacity={[0.5, 0.75, 1][k]} />)}
                {bad && <path d={bad} className="fg-bad" />}
                <text x={right + numbers * 0.52} y={mid + 6} className="fg-number" textAnchor="end">
                  {count(track.calls)}
                </text>
                <text x={width} y={mid + 6} className="fg-number" textAnchor="end" data-bad={track.failed > 0} data-off={!track.failed}>
                  {count(track.failed)}
                </text>
              </>
            ) : (
              <>
                <path d={`M${left} ${mid}H${right}`} className="fg-idle" />
                <text x={(left + right) / 2} y={mid - 8} className="fg-note" textAnchor="middle">
                  nobody called it
                </text>
              </>
            )}
          </g>
        );
      })}
      <Times from={calls.from} to={calls.to} x={left} width={wide} y={calls.tracks.length * tall + 42} />
    </svg>
  );
}

/** What called an agent, its steps and what it did, all on one time line. */
function One({ one, width, open }) {
  const clip = useId();
  const narrow = width < 640;
  const left = narrow ? 92 : 150,
    wide = Math.max(80, width - left),
    tall = 30;
  const x = (t) => left + ((t - one.from) / (one.to - one.from)) * wide;
  const rows = [
    ...one.callers.map((piece, i) => ({ label: i ? "" : "Called by", pieces: [piece], kind: "caller" })),
    ...(one.steps.length ? [{ label: "The agent", pieces: one.steps, kind: "step" }] : []),
    ...one.lanes.map((lane) => ({ label: lane.name, pieces: lane.pieces, kind: "lane", calls: lane.calls, failed: lane.failed })),
  ];
  let y = 4;
  const drawn = rows.map((row, i) => {
    if (i && row.kind !== rows[i - 1].kind) y += 14;
    const top = y;
    y += tall + 8;
    const { rows: lines, at } = stacked(row.pieces, row.kind === "lane" ? 4 : 1);
    const thick = (tall - 2 * (lines - 1)) / lines;
    return (
      <g key={i} data-row={row.kind}>
        <text x={0} y={top + 14} className={row.kind === "caller" ? "fg-note" : "fg-name"}>
          {row.label}
        </text>
        {row.calls !== undefined && (
          <text x={0} y={top + 28} className="fg-note">
            {count(row.calls)}
            {row.failed > 0 && `, ${count(row.failed)} failed`}
          </text>
        )}
        {row.pieces.map((piece, n) => {
          const a = x(piece.start),
            w = Math.max(1.4, x(piece.end) - a - 1);
          const known = piece.id !== undefined && (row.kind === "caller" || row.label === "Agents");
          const fits = lines === 1 && w > piece.name.length * 6.4 + 14;
          return (
            <g
              key={piece.id ?? n}
              className="fg-piece"
              data-kind={row.kind}
              data-tone={piece.tone}
              {...(known && {
                role: "button",
                tabIndex: 0,
                "aria-label": `${piece.name}, ${clock(piece.start)}, ${duration(piece.start, piece.end)}`,
                onClick: () => open(piece.id),
                onKeyDown: (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    open(piece.id);
                  }
                },
              })}
            >
              <title>{`${piece.name}, ${clock(piece.start)}, ${duration(piece.start, piece.end)}`}</title>
              <rect x={a} y={top + at[n] * (thick + 2)} width={w} height={thick} rx={Math.min(4, w / 3, thick / 3)} />
              {(fits || row.kind === "caller") && (
                <text x={a + 8} y={top + 20} clipPath={fits ? undefined : `url(#${clip})`}>
                  {piece.name}
                </text>
              )}
            </g>
          );
        })}
      </g>
    );
  });
  return (
    <svg width={width} height={y + 34} role="img" aria-label={one.headline}>
      <clipPath id={clip}>
        <rect x={0} y={0} width={width} height={y + 34} />
      </clipPath>
      {drawn}
      {one.back.map((t) => (
        <g key={t}>
          <path d={`M${x(t)} 0V${y}`} className="fg-back" />
          <text x={x(t)} y={y + 10} className="fg-note" data-bad textAnchor={x(t) > width - 40 ? "end" : "middle"}>
            sent back
          </text>
        </g>
      ))}
      <Times from={one.from} to={one.to} x={left} width={wide} y={y + 28} />
    </svg>
  );
}

export default function View({ sessionId, revision, full, back, chat }) {
  const [tab, turn] = useState("Swarm"),
    [run, choose] = useState(""),
    [agent, pick] = useState(null);
  const view = VIEWS[tab];
  const { data, error, refresh } = useJson(
    query(endpoint, {
      view,
      ...(!back && sessionId && { session: sessionId }),
      ...(run && { run }),
      ...(view === "one" && agent !== null && { id: String(agent) }),
    }),
    revision,
    3000,
  );
  const [ref, { width, height }] = useSize();
  const open = (id) => {
    pick(id);
    turn("One agent");
  };
  // The last answer of this view stays while the next one is on its way.
  const last = useRef({});
  if (data) last.current[view] = data;
  const shown = data ?? last.current[view];
  const body = shown?.[view];
  const current = shown?.runs.find((r) => r.id === shown.run);
  const inner = Math.max(0, width - 40);
  const everything = back ? "Everything of the last day" : "Everything in this session";
  const nobody = shown && (view === "swarm" ? !body.groups.length : view === "one" && !body);
  return (
    <Pane full={full}>
      <style>{css}</style>
      <ContextBar
        back={back}
        picker={
          shown && (
            <Picker
              label="Run"
              value={String(shown.run)}
              items={[...shown.runs.map((r) => ({ id: String(r.id), label: `${r.name}, ${clock(r.start, true)}` })), { id: "all", label: everything }]}
              select={(id) => {
                choose(id);
                pick(null);
              }}
            />
          )
        }
        meta={current && duration(current.start, current.ms === null ? shown.now : current.start + current.ms)}
      >
        <IconButton icon="refresh" label="Refresh" onClick={refresh} />
      </ContextBar>
      <Band>
        <Tabs tabs={Object.keys(VIEWS)} value={tab} onChange={turn} />
        {view === "one" && shown?.choices.length > 0 && (
          <Picker
            label="Agent"
            value={String(body?.id ?? "")}
            items={[
              ...(body && !shown.choices.some((c) => c.id === body.id) ? [{ id: String(body.id), label: body.name }] : []),
              ...shown.choices.map((c) => ({ id: String(c.id), label: `${c.name}, ${c.standing}` })),
            ]}
            select={(id) => pick(Number(id))}
          />
        )}
      </Band>
      {error && <ErrorBar message={error} />}
      <div className="tv-body">
        <CanvasRegion chat={chat}>
          <div className="fg-scroll" ref={ref}>
            {nobody && !error && <EmptyState>{view === "swarm" ? body.headline : "Nothing was called here yet"}</EmptyState>}
            {body && !nobody && width > 0 && (
              <>
                <h2>{body.headline}</h2>
                {view === "swarm" && (
                  <>
                    <Key groups={body.groups} />
                    <Swarm swarm={body} width={inner} height={height} open={open} />
                    <River {...body} width={inner} />
                  </>
                )}
                {view === "calls" && <Calls calls={body} width={inner} />}
                {view === "one" && <One one={body} width={inner} open={open} />}
              </>
            )}
          </div>
        </CanvasRegion>
      </div>
    </Pane>
  );
}
