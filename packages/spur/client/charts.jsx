// How fast the run goes and what a merged item costs (../src/pace.ts, ../src/cost.ts). The parts are read by pointing at them, or with the arrow keys.
const { useId, useLayoutEffect, useRef, useState } = React;

const STEP_COLOR = (step) => `var(--tack-step-${step.toLowerCase()})`;
const SPENT = [
  ["first", "First time"],
  ["cut", "Cut off, begun again"],
  ["slow", "Too slow, worked on again"],
  ["failed", "Failed, worked on again"],
  ["repair", "Repair and second check"],
];

const oneDigit = (value) => value.toFixed(1);
const time = (value) => (value < 99.95 ? `${oneDigit(value)} min` : `${oneDigit(value / 60)} h`);
const tokens = (value) => (value >= 999_500 ? `${oneDigit(value / 1e6)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value)));
const clock = (pace, at) =>
  new Date(at).toLocaleString(undefined, { ...(pace.to - pace.from > 20 * 3_600_000 && { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit" });

/** Over the part it is about, and inside the card. */
function Tip({ at, room, children }) {
  const box = useRef(null);
  const [left, setLeft] = useState(0);
  useLayoutEffect(() => setLeft(Math.max(0, Math.min(room - box.current.offsetWidth, at - box.current.offsetWidth / 2))), [at, room, children]);
  return (
    <div ref={box} className="ad-tip" style={{ left, bottom: "calc(100% + 8px)" }}>
      {children}
    </div>
  );
}

/** What is pointed at, or walked to with the arrow keys: `at` is its place in `count`. */
function useReading(count, find) {
  const [at, setAt] = useState(null);
  const step = { ArrowLeft: -1, ArrowRight: 1 };
  return {
    at,
    reading: {
      role: "img",
      tabIndex: 0,
      onPointerMove: (event) => setAt(find(event)),
      onPointerLeave: () => setAt(null),
      onBlur: () => setAt(null),
      onKeyDown: (event) => {
        if (!(event.key in step)) return;
        event.preventDefault();
        setAt(Math.max(0, Math.min(count - 1, (at ?? (step[event.key] > 0 ? -1 : count)) + step[event.key])));
      },
    },
  };
}

function Bar({ label, value, note, parts }) {
  const bar = useRef(null);
  const shown = parts.filter((part) => part.value > 0);
  const { at, reading } = useReading(shown.length, (event) =>
    // The gap after a part belongs to it.
    Math.max(0, [...bar.current.children].findLastIndex((part) => part.getBoundingClientRect().left <= event.clientX)),
  );
  const part = shown[at];
  const middle = () => {
    const [own, all] = [bar.current.children[at], bar.current];
    return { at: own.offsetLeft - all.offsetLeft + own.offsetWidth / 2, room: all.offsetWidth };
  };
  return (
    <div className="ad-cost">
      <div className="ad-card-head">
        <span className="tv-label">{label}</span>
        <b>
          {value} {note && <span>{note}</span>}
        </b>
      </div>
      {shown.length > 0 && (
        <div className="ad-bar-box">
          <div ref={bar} className="ad-bar" data-reading={part ? true : undefined} aria-label={`${label}: ${shown.map(({ name, text }) => `${name} ${text}`).join(", ")}`} {...reading}>
            {shown.map(({ name, value, color }, i) => (
              <i key={name} data-at={i === at || undefined} style={{ flexGrow: value, background: color }} />
            ))}
          </div>
          {part && (
            <Tip {...middle()}>
              <b>{part.name}</b>
              <span>{part.text}</span>
            </Tip>
          )}
        </div>
      )}
    </div>
  );
}

const [W, H, TOP, FLOOR] = [460, 96, 10, 90];

function Concurrency({ pace, live }) {
  const fill = useId().replaceAll(":", "");
  const chart = useRef(null);
  const { agents, merged, slices } = pace;
  const step = W / slices.length;
  const { at, reading } = useReading(slices.length, (event) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(slices.length - 1, Math.floor(((event.clientX - left) / width) * slices.length)));
  });
  const most = Math.max(agents.places, ...slices.map((slice) => slice.agents));
  const best = Math.max(1, ...slices.map((slice) => slice.merged));
  const y = (value) => FLOOR - (value / most) * (FLOOR - TOP);
  const x = (i) => (i + 0.5) * step;
  const line = slices.length === 1 ? `M0 ${y(slices[0].agents)}H${W}` : `M${slices.map((slice, i) => `${x(i).toFixed(1)} ${y(slice.agents).toFixed(1)}`).join("L")}`;
  const area = slices.length === 1 ? `${line}V${FLOOR}H0Z` : `${line}L${x(slices.length - 1).toFixed(1)} ${FLOOR}L${x(0).toFixed(1)} ${FLOOR}Z`;
  const headline = live ? `${agents.now} of ${agents.places} agents` : `${merged.total} merged in ${merged.hours} h`;
  const wide = Math.min(9, step * 0.6);
  return (
    <section className="ad-card ad-river" aria-label="Concurrency">
      <div className="ad-card-head">
        <span className="tv-label">Concurrency</span>
        <b>{headline}</b>
      </div>
      <div className="ad-river-box">
        <svg
          ref={chart}
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          aria-label={`Concurrency: ${headline}, ${agents.lastHour} on average in the last hour, ${merged.total} items merged. The arrow keys read it part by part.`}
          {...reading}
        >
          <defs>
            <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
              <stop className="ad-river-top" offset="0%" />
              <stop className="ad-river-foot" offset="100%" />
            </linearGradient>
          </defs>
          <rect width={W} height={H} fill="transparent" />
          <path className="ad-river-limit" d={`M0 ${y(agents.places)}H${W}`} />
          <path d={area} fill={`url(#${fill})`} />
          <path className="ad-river-line" d={line} />
          {at !== null && <path className="ad-river-cursor" d={`M${x(at)} 4V${FLOOR}`} />}
          {slices.map((slice, i) => {
            const tall = (slice.merged / best) * 46;
            return slice.merged > 0 && <rect key={i} className="ad-river-merged" x={x(i) - wide / 2} y={FLOOR - tall} width={wide} height={tall} rx="1" ry="0.5" />;
          })}
        </svg>
        {at !== null && slices[at] && (
          <Tip at={(x(at) / W) * chart.current.clientWidth} room={chart.current.clientWidth}>
            <b>{clock(pace, pace.from + at * pace.sliceMin * 60_000)}</b>
            <span>
              {slices[at].agents}/{agents.places} agents · +{slices[at].merged} merged
            </span>
          </Tip>
        )}
      </div>
      <div className="ad-river-axis">
        <span>{clock(pace, pace.from)}</span>
        <span className="ad-river-key">
          <span>
            <i data-key="agents" />
            agents
          </span>
          <span>
            <i data-key="merged" />
            merged
          </span>
          <span>
            <i data-key="limit" />
            limit {agents.places}
          </span>
        </span>
        <span>{clock(pace, pace.to)}</span>
      </div>
    </section>
  );
}

function Cost({ cost }) {
  const steps = (key, text) => cost.steps.map((one) => ({ name: one.step, value: one[key], text: text(one[key]), color: STEP_COLOR(one.step) }));
  const all = SPENT.reduce((sum, [key]) => sum + cost.spent[key], 0);
  const some = cost.items > 0;
  return (
    <section className="ad-card ad-costs" aria-label="Time, tokens and rework">
      <Bar label="Time per merged item" value={some ? (cost.minutes < 99.5 ? `${Math.round(cost.minutes)} min` : time(cost.minutes)) : "—"} note={!some && "none merged yet"} parts={some ? steps("minutes", time) : []} />
      <Bar
        label="Tokens per merged item"
        value={some && cost.tokens > 0 ? tokens(cost.tokens) : "—"}
        note={some && (cost.tokens > 0 ? `${Math.round(100 * cost.cached)}% cached` : "not counted")}
        parts={some ? steps("tokens", tokens) : []}
      />
      <Bar
        label="Rework"
        value={time(all - cost.spent.first)}
        note={`of ${time(all)}`}
        parts={SPENT.map(([key, name]) => ({ name, value: cost.spent[key], text: time(cost.spent[key]), color: `var(--tack-spent-${key})` }))}
      />
    </section>
  );
}

export function Charts({ run, live }) {
  return (
    <div className="ad-charts">
      {run.pace?.slices.length > 0 && <Concurrency pace={run.pace} live={live} />}
      {run.cost && <Cost cost={run.cost} />}
    </div>
  );
}
