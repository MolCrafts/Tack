// Agents at work, merges and what waits, on top of the panel (../src/pace.ts).
import { Inspector, Section, Table } from "../../../scripts/plugin-viewers/parts.jsx";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import css from "./pace.css";

const WIDTH = 480,
  HEIGHT = 36;
const long = (pace) => pace.to - pace.from > 20 * 3600000;
const clock = (pace, t) =>
  new Date(t).toLocaleString("en-GB", {
    ...(long(pace) && { month: "short", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
  });
const startOf = (pace, i) => pace.from + i * pace.sliceMin * 60000;
const span = (minutes) => (minutes < 60 ? minutes + " min" : minutes / 60 + " h");

/** One measure over the run; the figure above it says the slice under the pointer. */
function Over({ pace, label, value, note, said, name, children }) {
  const [at, point] = React.useState(null);
  const n = pace.slices.length;
  const slice = at === null ? undefined : pace.slices[at];
  return (
    <section>
      <div className="tv-label">{label}</div>
      <div className="ap-figure">
        <b>{slice ? said(slice) : value}</b>
        <span className="tv-meta tv-clip">{slice ? "from " + clock(pace, startOf(pace, at)) + ", " + span(pace.sliceMin) : note}</span>
      </div>
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={name}
        onPointerMove={(e) => {
          const { left, width } = e.currentTarget.getBoundingClientRect();
          point(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - left) / width) * n))));
        }}
        onPointerLeave={() => point(null)}
      >
        <rect width={WIDTH} height={HEIGHT} fill="transparent" />
        {children(at)}
        <path d={`M0 ${HEIGHT}H${WIDTH}`} className="ap-base" />
      </svg>
      <div className="ap-ends tv-meta">
        <span>{clock(pace, pace.from)}</span>
        <span>{clock(pace, pace.to)}</span>
      </div>
    </section>
  );
}

export function Pace({ pace, live, open }) {
  const { agents, merged, slices, waiting, sliceMin } = pace;
  const n = slices.length,
    wide = WIDTH / n;
  const most = Math.max(agents.places, ...slices.map((s) => s.agents), 1);
  const top = Math.max(...slices.map((s) => s.merged), 1);
  const y = (value) => HEIGHT - (value / most) * (HEIGHT - 3);
  const line = slices.map((s, i) => `${((i + 0.5) * wide).toFixed(1)} ${y(s.agents).toFixed(1)}`).join("L");
  const longest = Math.max(...waiting.map((w) => w.items.length), 1);
  return (
    <div className="ap">
      <style>{css}</style>
      <Over
        pace={pace}
        label="Agents at work"
        value={live ? `${agents.now} of ${agents.places}` : `${agents.lastHour} of ${agents.places}`}
        note={live ? `${agents.lastHour} on average in the last hour` : "on average in its last hour"}
        said={(s) => String(s.agents)}
        name={`Agents at work over time, ${agents.places} places`}
      >
        {(at) => (
          <>
            <path d={`M0 ${y(agents.places)}H${WIDTH}`} className="ap-limit" />
            {n > 1 && <path d={`M${wide / 2} ${HEIGHT}L${line}L${WIDTH - wide / 2} ${HEIGHT}Z`} className="ap-wash" />}
            <path d={n > 1 ? "M" + line : `M0 ${y(slices[0].agents)}H${WIDTH}`} className="ap-line" />
            {at !== null && <path d={`M${(at + 0.5) * wide} 0V${HEIGHT}`} className="ap-cursor" />}
          </>
        )}
      </Over>
      <Over
        pace={pace}
        label="Merged"
        value={`${merged.lastHour} in the last hour`}
        note={`${merged.total} in ${merged.hours} h, ${merged.perHour} per hour`}
        said={(s) => s.merged + " merged"}
        name={`Items merged in every ${span(sliceMin)}`}
      >
        {(at) =>
          slices.map((s, i) => {
            const tall = (s.merged / top) * (HEIGHT - 3);
            const thick = Math.min(24, Math.max(1, wide - 2));
            return s.merged > 0 && <rect key={i} className="ap-bar" opacity={at === null || at === i ? 1 : 0.5} x={(i + 0.5) * wide - thick / 2} y={HEIGHT - tall} width={thick} height={tall} />;
          })
        }
      </Over>
      <section>
        <div className="tv-label">{live ? "Waiting for" : "Left open"}</div>
        {waiting.slice(0, 5).map(({ why, items }) => (
          <button key={why} className="ap-why" onClick={open} title={`${why}: ${items.length}`}>
            <span className="tv-meta tv-clip">{why}</span>
            <i style={{ width: `${(100 * items.length) / longest}%` }} />
            <b>{items.length}</b>
          </button>
        ))}
        {waiting.length === 0 && <div className="tv-meta">{live ? "Nothing waits." : "Nothing."}</div>}
      </section>
    </div>
  );
}

/** Every number of the strip, and which items wait. */
export function PaceDetail({ pace, live, close }) {
  const { agents, merged, restarts, sliceMin } = pace;
  return (
    <Inspector
      label="Pace"
      title={live ? "What waits, and how fast it goes" : "How fast it went, and what was left"}
      meta={[`${merged.total} merged in ${merged.hours} h`, `${agents.places} agents at most`, restarts > 0 && `carried on ${restarts} time${restarts === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
      close={close}
    >
      {pace.waiting.map(({ why, items }) => (
        <Section key={why} label={`${why} (${items.length})`}>
          <Table
            columns={["Item", live ? "Waits" : "Since"]}
            rows={items.map((item) => [
              <>
                <span className="tv-mono">{item.slug}</span>
                {item.for && <div className="tv-meta">{item.for}</div>}
              </>,
              <span className="ap-when">{live ? duration(item.since) : clock(pace, Date.parse(item.since))}</span>,
            ])}
          />
        </Section>
      ))}
      <Section label={"Every " + span(sliceMin)}>
        <Table columns={["From", "Agents", "Merged"]} rows={pace.slices.map((s, i) => [clock(pace, startOf(pace, i)), s.agents, s.merged]).reverse()} />
      </Section>
    </Inspector>
  );
}
