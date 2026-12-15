// Shared layered graph and grouped lanes. Build through scripts/plugin-viewers/build.mjs.
import { IconButton, Pill, family, tone } from "./parts.jsx";
import { lineage } from "./graph.ts";
import { layered, lanes, pitch, ranks, routes } from "./layout.ts";
import css from "./canvas.css";
const { useLayoutEffect, useMemo, useRef, useState } = React;

function Edges({ links, positions, overview, line }) {
  const context = document.createElement("canvas").getContext("2d");
  context.font = "12px " + getComputedStyle(document.body).getPropertyValue("--dsh-font-family-text-default");
  const paths = routes([...positions.values()], links, (text) => context.measureText(text).width);
  // The active lineage is drawn last so it stays on top of the faint edges.
  const ordered = line ? paths.toSorted((a, b) => line.edges.has(a.link) - line.edges.has(b.link)) : paths;
  return (
    <svg width="1" height="1" aria-hidden="true">
      {ordered.map(({ link, role, status, d, label }) => {
        const lit = line?.edges.has(link);
        const danger = role === "contradicts";
        const own = danger ? "danger" : status && tone(status) !== "neutral" ? tone(status) : "wire";
        const color = lit ? (danger ? "danger" : "accent") : own;
        const opacity = line ? (lit ? 1 : overview ? 0.12 : 0.25) : overview ? 0.55 : 1;
        return (
          <g key={link.from + " " + link.to + " " + role} opacity={opacity}>
            <path
              d={d}
              fill="none"
              stroke={`var(--tack-${color})`}
              strokeWidth={lit ? 1.5 : 1}
              strokeDasharray={danger ? "5 4" : undefined}
            />
            {!overview && label && (!line || lit) && (
              <text textAnchor="middle" x={label.x} y={label.y + 4}>
                @{role}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function NodeContent({ node, level, related, preview }) {
  const run = node.kind === "run";
  if (level === "overview")
    return (
      <>
        <i className="tv-dot" />
        <span className="tv-clip tv-strong">{node.name}</span>
      </>
    );
  return (
    <>
      <span className="tv-row">
        <span className="tv-label">{node.cls ?? node.kind}</span>
        <span className="tv-grow" />
        {(!node.cls || level === "card") && node.status && <Pill status={node.status} />}
      </span>
      <span className={`tv-clip tv-strong${run ? " tv-mono" : ""}`}>{node.name}</span>
      {run && (
        <span className="tv-strip">
          {node.tasks.map((t, i) => (
            <i key={i} data-tone={tone(t.status)} />
          ))}
        </span>
      )}
      <span className={level === "card" ? "tv-preview" : "tv-clip tv-meta"}>{preview ? preview(node) : node.detail}</span>
      {level === "card" && (
        <span className="tv-chips">
          {related.slice(0, 2).map(({ node, role }) => (
            <span className="tv-clip tv-meta" title={`@${role} ${node.name}`} key={node.id + role}>
              @{role} {node.name}
            </span>
          ))}
          {related.length > 2 && <span className="tv-meta">+{related.length - 2}</span>}
        </span>
      )}
    </>
  );
}

function Minimap({ scene, offset, size, fit }) {
  const scale = Math.min(116 / Math.max(scene.w, size.w), 72 / Math.max(scene.h, size.h));
  return (
    <button className="tv-map" aria-label="Fit graph from minimap" onClick={fit}>
      <svg width="118" height="74">
        <g transform={`translate(${59 - (scene.w * scale) / 2} ${37 - (scene.h * scale) / 2}) scale(${scale})`}>
          {scene.nodes.map((n) => (
            <rect key={n.id} x={n.x} y={n.y} width={n.w} height={n.h} fill="var(--tack-wire)" />
          ))}
          <rect
            x={-offset.x}
            y={-offset.y}
            width={size.w}
            height={size.h}
            fill="var(--tack-accent)"
            fillOpacity=".06"
            stroke="var(--tack-accent)"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </svg>
    </button>
  );
}

const center = (n) => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

export function connections(nodes, links) {
  const index = new Map(nodes.map((n) => [n.id, n]));
  const related = new Map(nodes.map((n) => [n.id, []]));
  for (const link of links) {
    const { from, to, role } = link;
    related.get(from).push({ node: index.get(to), role, link });
    related.get(to).push({ node: index.get(from), role, link });
  }
  return related;
}

export function CanvasRegion({ chat, children }) {
  return (
    <div className="tv-plane">
      <style>{css}</style>
      {children}
      {chat && <div className="tack-chat">{chat}</div>}
    </div>
  );
}

export function Canvas({ nodes, links = [], groups, header, renderRow, preview, selected, open, full, references }) {
  const stage = useRef(null),
    buttons = useRef(new Map()),
    pointers = useRef(new Map()),
    dragged = useRef(false);
  const [size, resize] = useState({ w: 1, h: 1 });
  const [camera, move] = useState(null),
    [hover, setHover] = useState(null),
    [easing, ease] = useState(false);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize({ w: entry.contentRect.width, h: entry.contentRect.height }));
    observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  const width = camera?.width ?? size.w,
    height = camera?.height ?? size.h;
  const graph = useMemo(() => {
    if (groups) return { k: 1 };
    const context = document.createElement("canvas").getContext("2d");
    context.font = "500 13px " + getComputedStyle(stage.current ?? document.body).fontFamily;
    return ranks(
      nodes.map((n) => ({ ...n, chipWidth: Math.ceil(context.measureText(n.name).width) + 40 })),
      width,
      height,
    );
  }, [nodes, groups, width, height]);
  const [frameAll, setFrameAll] = useState(false);
  const k = camera?.k ?? (selected && !groups && !frameAll ? 1 : Math.max(0.1, graph.k));
  const overview = k < 0.6,
    level = overview ? "overview" : k > 1.4 ? "card" : "node";
  const columns = useRef(null);
  const [stepWidth, setStepWidth] = useState(58);
  useLayoutEffect(() => {
    if (!columns.current) return;
    const labels = Array.from(columns.current.querySelectorAll(".tv-label > span"));
    const observer = new ResizeObserver(() =>
      setStepWidth(12 + Math.ceil(Math.max(...labels.map((el) => el.getBoundingClientRect().width)))),
    );
    for (const label of labels) observer.observe(label);
    return () => observer.disconnect();
  }, [overview, header]);
  const [heights, measure] = useState(new Map());
  useLayoutEffect(() => {
    if (groups || level !== "card") return;
    const observer = new ResizeObserver((entries) => {
      measure((previous) => {
        const next = new Map(previous);
        for (const entry of entries) next.set(entry.target.dataset.id, entry.borderBoxSize[0].blockSize);
        return next;
      });
    });
    for (const button of buttons.current.values()) observer.observe(button);
    return () => observer.disconnect();
  }, [level, groups, nodes]);
  const place = (zoom) => (groups ? lanes(groups, zoom, width) : layered(graph.rows, zoom, width, heights));
  const scene = place(k);
  const positions = new Map(scene.nodes.map((n) => [n.id, n]));
  const focus = positions.get(selected);
  const origin = focus && !frameAll && !groups && !overview ? center(focus) : { x: scene.w / 2, y: scene.h / 2 };
  const reserve = groups || full ? 0 : 112;
  const centered = (size.h - reserve - scene.h) / 2;
  const top = focus && scene.h + reserve <= size.h ? centered + (full ? 0 : 16) : (size.h - reserve) / 2 - origin.y;
  const laneTop = header && !overview ? 52 : full ? 54 : 18;
  const chips = (s) => ({ x: (size.w - s.w) / 2, y: Math.max(36, (size.h - reserve - s.h) / 2) });
  const offset = camera ?? {
    x: groups ? 16 : overview ? chips(scene).x : size.w / 2 - origin.x,
    y: groups ? laneTop : overview ? chips(scene).y : top,
  };
  const related = references ?? connections(scene.nodes, links);
  const active = hover ?? selected;
  const line = useMemo(() => (active && !groups ? lineage(links, active) : null), [links, active, groups]);
  const fit = () => {
    ease(true);
    setFrameAll(true);
    move(null);
  };
  useLayoutEffect(() => {
    if (!easing) return;
    const frame = requestAnimationFrame(() => {
      if (!stage.current.querySelector(".tv-world").getAnimations().length) ease(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [easing, camera]);
  const previous = useRef(selected);
  useLayoutEffect(() => {
    if (selected === previous.current) return;
    if (!selected) buttons.current.get(previous.current)?.focus({ preventScroll: true });
    previous.current = selected;
    setHover(null);
    setFrameAll(false);
    ease(true);
    move(null);
  }, [selected]);

  // Anchor the nearest node through semantic changes, including repacking into chips.
  function zoom(factor, point = { x: size.w / 2, y: size.h / 2 }, target = point, animate = true) {
    const next = Math.max(0.1, Math.min(3, k * factor));
    const local = { x: point.x - offset.x, y: point.y - offset.y };
    const nearest = scene.nodes.reduce((a, b) => (distance(local, center(a)) < distance(local, center(b)) ? a : b));
    const nextScene = place(next);
    const before = center(nearest),
      after = center(nextScene.nodes.find((n) => n.id === nearest.id));
    ease(animate);
    const anchored = {
      x: target.x - after.x + ((before.x - local.x) * next) / k,
      y: target.y - after.y + ((before.y - local.y) * next) / k,
    };
    const framed =
      next < 0.6 ? chips(nextScene) : { x: (size.w - nextScene.w) / 2, y: (size.h - reserve - nextScene.h) / 2 };
    move({ width, height, k: next, ...(animate && !groups ? framed : anchored) });
  }
  function point(event) {
    const rect = stage.current.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }
  useLayoutEffect(() => {
    const el = stage.current;
    const wheel = (e) => {
      e.preventDefault();
      if (groups && !e.ctrlKey && !e.metaKey && scene.h + laneTop > size.h) {
        const y = Math.max(size.h - scene.h, Math.min(laneTop, offset.y - e.deltaY));
        move({ width, height, k, x: offset.x, y });
        return;
      }
      zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), point(e), undefined, false);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });
  function down(e) {
    if (e.button !== 0 || e.target.closest(".tv-map,.tv-zoom")) return;
    if (!pointers.current.size) dragged.current = false;
    pointers.current.set(e.pointerId, point(e));
    e.target.setPointerCapture(e.pointerId);
  }
  function pan(e) {
    const last = pointers.current.get(e.pointerId);
    if (!last) return;
    const now = point(e);
    if (!dragged.current && distance(now, last) < 3) return;
    dragged.current = true;
    pointers.current.set(e.pointerId, now);
    const other = [...pointers.current].find(([id]) => id !== e.pointerId)?.[1];
    if (other)
      zoom(distance(other, now) / Math.max(1, distance(other, last)), midpoint(other, last), midpoint(other, now), false);
    else {
      ease(false);
      move({ width, height, k, x: offset.x + now.x - last.x, y: offset.y + now.y - last.y });
    }
  }
  const up = (e) => pointers.current.delete(e.pointerId);
  const spacing = pitch(k);
  return (
    <div
      className="tv-stage"
      ref={stage}
      onPointerDown={down}
      onPointerMove={pan}
      onPointerUp={up}
      onPointerCancel={up}
      style={{ backgroundSize: `${spacing}px ${spacing}px`, backgroundPosition: `${offset.x}px ${offset.y}px` }}
    >
      <div
        className="tv-world"
        data-easing={easing}
        onTransitionEnd={() => ease(false)}
        style={{
          "--step-width": stepWidth + "px",
          transform: `translate(${Math.round(offset.x)}px,${Math.round(offset.y)}px)`,
        }}
      >
        {header && !overview && (
          <div ref={columns} style={{ position: "absolute", top: -34, width: scene.w }}>
            {header}
          </div>
        )}
        {!groups && <Edges links={links} positions={positions} overview={overview} line={line} />}
        {scene.labels.map(({ w, y, text }, i) => (
          <span key={i} className="tv-label tv-clip" style={{ width: w, top: y }}>
            {text}
          </span>
        ))}
        {scene.nodes.map((n) => (
          <button
            key={n.id}
            ref={(el) => (el ? buttons.current.set(n.id, el) : buttons.current.delete(n.id))}
            className="tv-node"
            data-id={n.id}
            data-lane={!!groups}
            data-placeholder={!!n.placeholder}
            disabled={n.disabled}
            data-doc={n.kind === "doc" && !overview}
            data-level={level}
            data-mine={n.mine}
            data-tone={n.cls ? family(n.cls) : n.kind === "run" && !overview ? "neutral" : tone(n.status)}
            aria-label={n.name}
            title={n.name}
            data-faded={!!line && !line.nodes.has(n.id)}
            style={{ left: n.x, top: n.y, width: n.w, height: !groups && level === "card" ? "auto" : n.h }}
            aria-pressed={selected === n.id}
            onFocus={(event) => {
              if (!event.currentTarget.matches(":focus-visible")) return;
              if (n.x + offset.x < 0 || n.y + offset.y < 0 || n.x + offset.x + n.w > size.w || n.y + offset.y + n.h > size.h)
                move({ width, height, k, x: size.w / 2 - center(n).x, y: size.h / 2 - center(n).y });
            }}
            onMouseEnter={() => setHover(n.id)}
            onMouseLeave={() => setHover(null)}
            onClick={(e) => {
              if (!e.detail || !dragged.current) open(n.id);
            }}
          >
            {n.placeholder ? (
              n.placeholder
            ) : groups ? (
              overview ? (
                <span className="tv-row" style={{ width: "100%" }}>
                  <span className="tv-clip tv-grow">{n.name}</span>
                  <Pill status={n.status} />
                </span>
              ) : (
                renderRow(n)
              )
            ) : (
              <NodeContent node={n} level={level} preview={preview} related={related.get(n.id)} />
            )}
          </button>
        ))}
      </div>
      {!full && !groups && <Minimap scene={scene} size={size} offset={offset} fit={fit} />}
      <div className="tv-zoom tv-row">
        <IconButton icon="minus" label="Zoom out" onClick={() => zoom(0.8)} />
        <output>{Math.floor(k * 100 + 1e-8)}%</output>
        <IconButton icon="plus" label="Zoom in" onClick={() => zoom(1.25)} />
        <IconButton icon="fit" label="Zoom to fit" onClick={fit} />
      </div>
    </div>
  );
}
