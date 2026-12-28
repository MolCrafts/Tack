// What a merged item costs by step, and what was done again (../src/cost.ts), as proportional strips.
const STEP_COLORS = {
  Research: "#8fb0f2",
  Implement: "#2148a8",
  Port: "#4a70c9",
  Review: "#5f8ae0",
  Simplify: "#b9cef8",
  Optimize: "#2959cc",
  Verify: "#7a9deb",
  Merge: "#0b7a4b",
};
const SPENT = [
  ["first", "First time", "#c5d3e8"],
  ["cut", "Cut off, begun again", "#8a4700"],
  ["slow", "Too slow, worked on again", "#c26a0a"],
  ["failed", "Failed, worked on again", "#e09a45"],
  ["repair", "Repair and second check", "#f1cc9a"],
];

const oneDigit = (value) => value.toFixed(1);
const time = (value) => (value < 99.95 ? `${oneDigit(value)} min` : `${oneDigit(value / 60)} h`);
const tokens = (value) => (value >= 999_500 ? `${oneDigit(value / 1e6)}M` : value >= 1000 ? `${Math.round(value / 1000)}k` : String(Math.round(value)));

function Strip({ headline, note, parts, wide }) {
  const shown = parts.filter((part) => part.value > 0);
  return (
    <div className="ad-strip" data-wide={wide}>
      <div className="ad-strip-head">
        <h3>{headline}</h3>
        <span>{note}</span>
      </div>
      <div className="ad-strip-bar" aria-hidden="true">
        {shown.map((part) => (
          <i key={part.name} title={`${part.name}: ${part.text}`} style={{ flexGrow: part.value, background: part.color }} />
        ))}
      </div>
      <dl className="ad-strip-legend">
        {shown.map((part) => (
          <div key={part.name}>
            <dt>
              <i style={{ background: part.color }} />
              {part.name}
            </dt>
            <dd>{part.text}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function AutodevCost({ cost }) {
  const steps = (key, text) => cost.steps.map((one) => ({ name: one.step, value: one[key], text: text(one[key]), color: STEP_COLORS[one.step] }));
  const all = SPENT.reduce((sum, [key]) => sum + cost.spent[key], 0);
  const again = all - cost.spent.first;
  return (
    <>
      <section className="mc-card ad-cost" aria-label="Time and tokens per merged item">
        {cost.items === 0 ? (
          <span className="tv-meta">Time and tokens per step show once an item is merged.</span>
        ) : (
          <>
            <Strip headline={cost.minutes < 99.5 ? `${Math.round(cost.minutes)} min` : time(cost.minutes)} note="of agent work per merged item" parts={steps("minutes", time)} />
            {cost.tokens > 0 ? (
              <Strip headline={`${tokens(cost.tokens)} tokens`} note={`per merged item, ${Math.round(100 * cost.cached)}% of input from cache`} parts={steps("tokens", tokens)} />
            ) : (
              <span className="ad-strip tv-meta">This run counted no tokens.</span>
            )}
          </>
        )}
      </section>
      {again > 0 && (
        <section className="mc-card ad-cost" aria-label="Agent time cut off or done again">
          <Strip
            wide
            headline={time(again)}
            note={`of ${time(all)} agent time was cut off or done again`}
            parts={SPENT.map(([key, name, color]) => ({ name, value: cost.spent[key], text: time(cost.spent[key]), color }))}
          />
        </section>
      )}
    </>
  );
}
