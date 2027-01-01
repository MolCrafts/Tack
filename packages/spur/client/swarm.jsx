// Every item of the run at the stage it has reached: circles sized by how many are there, from left to right, or from top to bottom where the pane is narrow.
import { useSize } from "../../../scripts/plugin-viewers/mission.jsx";
import { ATTENTION, clustersOf, layFrame, leastHeight, markSize, moved } from "./layout.ts";
import { Mark, Marks, pressable, Spark } from "./marks.jsx";
import { TONE_NAMES } from "./model.ts";

const { useLayoutEffect, useMemo, useRef, useState } = React;

/** How near the pointer has to be to a mark, in px. */
const REACH = 13;
const MOST_FLIGHTS = 12;

const rem = () => parseFloat(getComputedStyle(document.documentElement).fontSize);
const inWords = (items) =>
  ATTENTION.map((tone) => [tone, items.filter((item) => item.tone === tone).length])
    .filter(([, count]) => count > 0)
    .map(([tone, count]) => `${count} ${TONE_NAMES[tone].toLowerCase()}`)
    .join(", ") || "no items";

/** One path a state: what the filter leaves out first and faint, the rest over it. */
function AllMarks({ dots, size, facet, only }) {
  const out = ({ slug, tone }) => (facet !== "" && facet !== tone) || (only !== undefined && !only.has(slug));
  const of = (tone, dim) => dots.filter(({ item }) => item.tone === tone && out(item) === dim);
  return [true, false].flatMap((dim) =>
    ATTENTION.map((tone) => <Marks key={tone + dim} tone={tone} points={of(tone, dim)} size={size} dim={dim} />),
  );
}

/** Proportional status ring for stages above AGGREGATE_AT items. */
function AggregateRing({ x, y, r, items, facet, only }) {
  const ringR = Math.max(8, r - 2.5);
  const circ = 2 * Math.PI * ringR;
  const total = items.length;
  const match = ({ slug, tone }) => (facet === "" || facet === tone) && (only === undefined || only.has(slug));
  const segments = [];
  let offset = 0;
  for (const tone of ATTENTION) {
    const group = items.filter((item) => item.tone === tone);
    if (group.length === 0) continue;
    const len = (group.length / total) * circ;
    const active = group.some(match);
    segments.push({ tone, len, offset, dim: !active });
    offset += len;
  }
  const gap = segments.length > 1 ? 2 : 0;
  const shown = facet !== "" || only !== undefined ? items.filter(match).length : total;
  const fontSize = Math.max(11, Math.min(18, Math.round(r * 0.44)));
  return (
    <g className="ad-agg" pointerEvents="none">
      {segments.map(({ tone, len, offset: start, dim }) => {
        const minLen = tone === "blocked" || tone === "deciding" ? 8 : 3;
        return (
          <circle
            key={tone}
            className="ad-agg-seg ad-marks"
            data-tone={tone}
            data-dim={dim || undefined}
            cx={x}
            cy={y}
            r={ringR}
            strokeDasharray={`${Math.max(minLen, len - gap).toFixed(2)} ${circ.toFixed(2)}`}
            strokeDashoffset={(-start).toFixed(2)}
            transform={`rotate(-90 ${x} ${y})`}
          />
        );
      })}
      <text className="ad-agg-total" x={x} y={y} textAnchor="middle" dominantBaseline="central" style={{ fontSize }}>
        {shown}
      </text>
    </g>
  );
}

function Ribbon({ from, to, index, down, live }) {
  const half = Math.max(2, Math.min(8, Math.sqrt(Math.min(from.items.length, to.items.length) + 1) * 1.4));
  return (
    <>
      <rect
        className="ad-ribbon"
        rx={half}
        ry={half}
        {...(down ? { x: from.x - half, y: from.y, width: half * 2, height: to.y - from.y } : { x: from.x, y: from.y - half, width: to.x - from.x, height: half * 2 })}
      />
      {live && from.items.length > 0 && (
        <Spark
          tone={to.name === "Merged" ? "merged" : "working"}
          r="2.4"
          dur={`${(1.5 + (index % 3) * 0.4).toFixed(2)}s`}
          begin={`-${(index * 0.2).toFixed(2)}s`}
          path={down ? `M${from.x} ${from.y + from.r} L${to.x} ${to.y - to.r}` : `M${from.x + from.r} ${from.y} L${to.x - to.r} ${to.y}`}
        />
      )}
    </>
  );
}

/** Over the circles between the two stages, or to the right of them where the run flows down. */
function wayBack({ from, to, between, down, line }) {
  if (!down) {
    const top = from.y - Math.max(from.r, to.r);
    const peak = Math.max(line + 6, top - 56);
    const tip = to.y - to.r - 5;
    return {
      way: `M${from.x} ${from.y - from.r - 6} C${from.x} ${peak} ${to.x} ${peak} ${to.x} ${tip - 7}`,
      arrow: `${to.x},${tip} ${to.x - 4},${tip - 7} ${to.x + 4},${tip - 7}`,
      label: { x: (from.x + to.x) / 2, y: peak + (top - peak) * 0.25 - 10, textAnchor: "middle" },
    };
  }
  const [start, tip] = [from.x + from.r + 6, to.x + to.r + 5];
  const side = from.x + Math.max(...between.map(({ r }) => r)) + 12;
  // The curve comes three quarters of the way to its handles.
  const peak = (side - Math.min(start, tip) / 4) / 0.75;
  return {
    way: `M${start} ${from.y} C${peak} ${from.y} ${peak} ${to.y} ${tip + 7} ${to.y}`,
    arrow: `${tip},${to.y} ${tip + 7},${to.y - 4} ${tip + 7},${to.y + 4}`,
    label: { x: side + 8, y: (from.y + to.y) / 2 },
  };
}

function SentBack({ count, from, to, between, down, line, live }) {
  const { way, arrow, label } = wayBack({ from, to, between, down, line });
  return (
    <>
      <path className="ad-arc" data-live={live || undefined} d={way} />
      {live && <Spark r="2.8" dur="2.3s" path={way} />}
      <polygon className="ad-arrow" points={arrow} />
      <text className="ad-stage-count" {...label}>
        {count} sent{" "}
        {down ? (
          <tspan x={label.x} dy={line}>
            back
          </tspan>
        ) : (
          "back"
        )}
      </text>
    </>
  );
}

/** Lets an item that went on fly from where its mark was to where it is. */
function useFlights(dots, frame, scene) {
  const layer = useRef(null);
  const before = useRef({ dots: [], frame: null, scene: "" });
  useLayoutEffect(() => {
    const last = before.current;
    before.current = { dots, frame, scene };
    // Another run or another layout: the places of before mean nothing here.
    if (last.frame !== frame || last.scene !== scene || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    for (const { from, to } of moved(last.dots, dots).slice(0, MOST_FLIGHTS)) {
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("r", "5.5");
      dot.setAttribute("class", "ad-spark");
      dot.dataset.tone = "working";
      layer.current.append(dot);
      const at = ({ x, y }) => ({ transform: `translate(${x}px, ${y}px)` });
      dot.animate([at(from), at(to)], { duration: 800, easing: "cubic-bezier(0.32, 0.72, 0, 1)" }).finished.then(
        () => dot.remove(),
        () => dot.remove(),
      );
    }
  }, [dots, frame, scene]);
  return layer;
}

function Flow({ width, height, stages, sentBack, live, facet, only, selected, scene, onItem, onStage }) {
  const [near, setNear] = useState(null);
  const held = useRef(undefined);
  const em = rem();
  const line = em * 0.875;
  const { frame, clusters, dots } = useMemo(() => {
    const frame = layFrame(stages.map((stage) => stage.items.length), width, height, em, held.current);
    held.current = frame;
    const clusters = clustersOf(stages, frame);
    return { frame, clusters, dots: clusters.flatMap((cluster) => cluster.dots) };
  }, [stages, width, height, em]);
  const { down } = frame;
  const flights = useFlights(dots, frame, scene);
  const size = markSize(frame.unit);
  const chosen = dots.find(({ item }) => item.slug === selected);
  const [back, again] = ["Implement", "Review"].map((name) => clusters.findIndex((cluster) => cluster.name === name));

  function nearest(event) {
    const box = event.currentTarget.getBoundingClientRect();
    const [px, py] = [event.clientX - box.left, event.clientY - box.top];
    const away = (dot) => Math.hypot(dot.x - px, dot.y - py);
    const best = dots.reduce((one, dot) => (one === null || away(dot) < away(one) ? dot : one), null);
    return best !== null && away(best) < REACH ? best : null;
  }

  return (
    <>
      <svg
        className="ad-swarm-svg"
        viewBox={`0 0 ${width} ${height}`}
        data-down={down || undefined}
        role="group"
        aria-label="Items by stage"
        data-near={near !== null || undefined}
        onPointerMove={(event) => setNear(nearest(event))}
        onPointerLeave={() => setNear(null)}
        onClick={(event) => {
          const name = event.target.closest("[data-stage]")?.dataset.stage;
          const hit = nearest(event);
          if (hit) onItem(hit.item.slug, hit.item.stage);
          else if (name) onStage(name);
        }}
      >
        {clusters.slice(1).map((to, i) => (
          <Ribbon key={to.name} from={clusters[i]} to={to} index={i} down={down} live={live} />
        ))}
        {sentBack > 0 && (
          <SentBack count={sentBack} from={clusters[again]} to={clusters[back]} between={clusters.slice(back, again + 1)} down={down} line={line} live={live} />
        )}
        {clusters.map(({ name, items, x, y, r, aggregate }) => {
          const worst = ["blocked", "deciding"].find((tone) => items.some((item) => item.tone === tone));
          const empty = items.length === 0;
          const label = down ? { x: x - r - 10, textAnchor: "end" } : { x, textAnchor: "middle" };
          const under = down ? y - 3 : y + r + line + 4;
          return (
            <g
              key={name}
              className="ad-stage"
              data-stage={name}
              data-empty={empty || undefined}
              data-aggregate={aggregate || undefined}
              aria-label={`${name}: ${inWords(items)}`}
              {...pressable(() => onStage(name))}
            >
              <circle cx={x} cy={y} r={r} data-tone={!aggregate ? worst : undefined} />
              {aggregate && <AggregateRing x={x} y={y} r={r} items={items} facet={facet} only={only} />}
              <text className="ad-stage-name" {...label} y={under}>
                {name}
              </text>
              <text className="ad-stage-count" {...label} y={under + line}>
                {items.length}
              </text>
            </g>
          );
        })}
        <g pointerEvents="none">
          <AllMarks dots={dots} size={size} facet={facet} only={only} />
          {chosen && <circle className="ad-chosen" cx={chosen.x} cy={chosen.y} r={size * 0.75 + 4} />}
        </g>
        <g ref={flights} pointerEvents="none" />
      </svg>
      {near && (
        <div
          className="ad-tip"
          style={{ ...(down ? { left: 0, right: 0, marginInline: "auto" } : near.x > width / 2 ? { right: width - near.x + 12 } : { left: near.x + 12 }), ...(near.y > 48 ? { bottom: height - near.y + 10 } : { top: near.y + 10 }) }}
        >
          <Mark tone={near.item.tone} />
          <b className="tv-mono">{near.item.slug}</b>
          <span className="tv-clip">{near.item.hint}</span>
        </div>
      )}
    </>
  );
}

export function Swarm(props) {
  const [box, { width, height }] = useSize();
  const least = leastHeight(props.stages.map(({ items }) => items.length), width, rem());
  return (
    <section className="ad-card ad-swarm" aria-label="Swarm">
      <div ref={box} className="ad-swarm-stage" style={{ minHeight: least }}>
        {width > 0 && <Flow {...props} width={width} height={Math.max(least, height)} />}
      </div>
    </section>
  );
}
