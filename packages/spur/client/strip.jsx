// What stands around the swarm: how the run goes, a target branch that fails, and what happened last.
import { Mark } from "./marks.jsx";
import { TONE_NAMES } from "./model.ts";

const SLOT_BARS = 8;
const DAY = 24 * 3_600_000;
/** The time of day, with the date once that is needed. */
export const stamp = (at) =>
  new Date(at).toLocaleString(undefined, { ...(Date.now() - Date.parse(at) > DAY && { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", second: "2-digit" });

function Slots({ agents: { now, places } }) {
  return (
    <span className="ad-figure" data-figure="slots">
      Slots
      <span className="ad-slots" aria-hidden="true">
        {Array.from({ length: SLOT_BARS }, (_, i) => (
          <i key={i} data-on={i < Math.round((now / places) * SLOT_BARS) || undefined} />
        ))}
      </span>
      <b>
        {now}/{places}
      </b>
    </span>
  );
}

function Gates({ met, measured, live }) {
  const percent = Math.round((100 * met) / measured);
  return (
    <span className="ad-figure" title={`${met} of ${measured} measured speed gates met`}>
      Gates passed
      <span className="ad-gates" data-live={live || undefined} aria-hidden="true">
        <i style={{ width: `${percent}%` }} />
      </span>
      <b>{percent}%</b>
    </span>
  );
}

function Trunk({ name, suite, waiting, merging, live }) {
  return (
    <span className="ad-figure">
      {suite && (
        <>
          <Mark tone={suite.ok ? "merged" : "blocked"} pulse={live} />
          <span className="ad-said">{suite.ok ? "passing" : "failing"}</span>
        </>
      )}
      <b>{name}</b>
      {suite && <span className="tv-mono">{suite.commit.slice(0, 7)}</span>}
      <span>
        <b>{waiting}</b> to merge
      </span>
      {merging > 0 && (
        <span>
          <b>{merging}</b> merging
        </span>
      )}
    </span>
  );
}

/** The areas of the run, each with what is merged of what is known; one opens what its lead answers for. */
function Areas({ areas, area, onArea }) {
  return (
    <div className="ad-facets" role="group" aria-label="Areas">
      {areas.map(({ id, name, merged, items }) => (
        <button key={id} type="button" aria-pressed={area === id} title={`${merged} of ${items.length} items merged`} onClick={() => onArea(id)}>
          <span className="tv-clip">{name}</span>
          <b>
            {merged}/{items.length}
          </b>
        </button>
      ))}
    </div>
  );
}

/** What the chief of staff said last; the whole of it, and what it said before, are one click away. */
export function LastReport({ reports, onOpen }) {
  if (reports.length === 0) return null;
  const [{ at, text }] = reports;
  return (
    <section className="ad-card ad-report" aria-label="Last report">
      <p>{text}</p>
      <button type="button" className="ad-more" onClick={onOpen}>
        Report of {stamp(at)}
      </button>
    </section>
  );
}

export function Telemetry({ run, model, live, facet, onFacet, area, onArea }) {
  const { pace } = run;
  const { counts, gates, stages, trunk } = model;
  const at = (stage) => stages.find(({ name }) => name === stage).items.length;
  return (
    <div className="ad-card ad-telemetry">
      <div className="ad-figures">
        <Slots agents={pace.agents} />
        {gates.measured > 0 && <Gates {...gates} live={live} />}
        <Trunk {...trunk} waiting={at("To merge")} merging={at("Merging")} live={live} />
        <span className="ad-figure">
          <span>
            <b>{pace.merged.perHour}</b> merged/h
          </span>
          <span>
            for <b>{pace.merged.hours} h</b>
          </span>
        </span>
      </div>
      <div className="ad-facets" role="group" aria-label="Filter items by state">
        {["working", "waiting", "deciding", "blocked", "merged"]
          .filter((tone) => counts[tone] > 0 || tone === facet)
          .map((tone) => (
            <button key={tone} type="button" aria-pressed={facet === tone} onClick={() => onFacet(facet === tone ? "" : tone)}>
              <Mark tone={tone} />
              {TONE_NAMES[tone]}
              <b>{counts[tone]}</b>
            </button>
          ))}
      </div>
      {model.areas.length > 0 && <Areas areas={model.areas} area={area} onArea={onArea} />}
    </div>
  );
}

/** Stands here only while it is so. */
export function TrunkRed({ name, suite }) {
  if (suite?.ok !== false) return null;
  return (
    <section className="ad-notice" data-tone="danger" aria-label="Trunk red">
      <Mark tone="blocked" />
      <b className="tv-mono">{suite.commit.slice(0, 7)}</b>
      <p>
        The complete suites failed on {name} at {stamp(suite.at)}.
      </p>
    </section>
  );
}

export function LiveBar({ latest, live, provider, total }) {
  return (
    <div className="ad-card ad-live">
      {latest && (
        <div>
          <Mark tone={latest.tone} pulse={live} />
          <span className="tv-mono">{stamp(latest.at)}</span>
          <b className="tv-mono">{latest.slug}</b>
          <span className="tv-clip">{latest.said}</span>
          {latest.value && <b data-tone="success">{latest.value}</b>}
        </div>
      )}
      <span>
        {provider} <b>{total}</b> items
      </span>
    </div>
  );
}
