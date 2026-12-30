// Shared layered graph and grouped lanes. Build through scripts/plugin-viewers/build.mjs.
import { ContextMenu, IconButton, Icon, State, TypeIcon, paint, Legend } from "./parts.jsx";
import { lineage } from "./graph.ts";
import { layered, layeredHorizontal, lanes, pitch, ranks, ranksHorizontal, routes, bezierRoutes } from "./layout.ts";
import css from "./canvas.css";
const { useLayoutEffect, useMemo, useRef, useState } = React;

function Edges({ links, positions, overview, line, flow, frames, horizontal }) {
  const arrow = React.useId();
  const context = document.createElement("canvas").getContext("2d");
  context.font = "12px " + getComputedStyle(document.body).getPropertyValue("--dsh-font-family-text-default");
  const paths = horizontal
    ? bezierRoutes([...positions.values()], links, (text) => context.measureText(text).width)
    : routes([...positions.values()], links, (text) => context.measureText(text).width);
  // The active lineage is drawn last so it stays on top of the faint edges.
  const ordered = line ? paths.toSorted((a, b) => line.edges.has(a.link) - line.edges.has(b.link)) : paths;
  // Paint labels after every path so a crossing edge never strikes through text.
  const labels = [];
  return (
    <svg width="1" height="1" aria-hidden="true">
      {flow && (
        <defs>
          <marker
            id={arrow}
            viewBox="0 0 8 8"
            refX="8"
            refY="4"
            markerWidth="8"
            markerHeight="8"
            orient="auto"
            markerUnits="userSpaceOnUse"
          >
            <polygon points="0,0 8,4 0,8" fill="context-stroke" />
          </marker>
        </defs>
      )}
      {frames.map((frame) => {
        const start = positions.get(frame.until),
          end = positions.get(frame.body[0]);
        if (!start || !end) return null;
        const y1 = start.y + start.h * (start === end ? 0.75 : 0.5),
          y2 = end.y + end.h * (start === end ? 0.25 : 0.5);
        return (
          <g key={frame.until}>
            <path
              data-back={frame.until}
              d={`M${start.x + start.w} ${y1} H${frame.rail} V${y2} H${end.x + end.w}`}
              fill="none"
              stroke="var(--tack-accent)"
              strokeWidth="1.5"
              markerEnd={`url(#${arrow})`}
            />
            <text x={frame.rail + 6} y={(y1 + y2) / 2}>
              next iteration
            </text>
          </g>
        );
      })}
      {ordered.map(({ link, role, d, label }) => {
        const lit = line?.edges.has(link);
        const color = lit ? "accent" : "wire";
        const opacity = line ? (lit ? 1 : 0.35) : flow ? 1 : 0.7;
        const exit = frames.find((f) => f.until === link.from && f.on_exit === link.to);
        const target = positions.get(link.to);
        // Leave a clear break for each loop heading, then resume at its first task.
        const entry = frames
          .filter((f) => f.body.includes(link.to) && !f.body.includes(link.from) && target.y === f.y + 66)
          .at(-1);
        const endX = target.x + target.w / 2;
        const source = positions.get(link.from);
        const startX = source.x + source.w / 2;
        const startY = source.y + source.h;
        const path = entry
          ? `M${startX} ${startY} V${entry.y - 10} H${endX} V${entry.y} M${endX} ${entry.y + 54} V${target.y}`
          : d;
        const key = link.from + " " + link.to + " " + role;
        if (exit) {
          labels.push(
            <text key={key} opacity={opacity} x={target.x + target.w / 2 + 9} y={target.y - 10}>
              {role || "exit"}
            </text>,
          );
        } else if (!entry && !overview && label && (!line || lit)) {
          labels.push(
            <text key={key} textAnchor="middle" x={label.x} y={label.y + 4}>
              {role}
            </text>,
          );
        }
        return (
          <g key={key} opacity={opacity}>
            <path
              d={path}
              fill="none"
              stroke={`var(--tack-${color})`}
              data-from={link.from}
              data-to={link.to}
              markerEnd={flow ? `url(#${arrow})` : undefined}
              strokeWidth={lit ? 1.75 : flow ? 1.5 : 1}
            />
          </g>
        );
      })}
      {labels}
    </svg>
  );
}

function NodeContent({ flow, node, level, related, preview }) {
  const run = node.kind === "run";
  if (level === "overview")
    return (
      <>
        <TypeIcon type={run ? "Run" : node.cls} />
        <span className="tv-clip tv-strong">{node.name}</span>
        <State value={node.progress} />
      </>
    );
  return (
    <>
      <span className="tv-row">
        <TypeIcon type={run ? "Run" : node.cls} />
        <span className="tv-label tv-clip">{node.cls ?? node.kind}</span>
        <span className="tv-grow" />
        <State value={node.progress} />
      </span>
      <span className={`tv-clip tv-strong${run ? " tv-mono" : ""}`}>{node.name}</span>
      <span className={level === "card" ? "tv-preview" : "tv-clip tv-meta"}>{preview ? preview(node) : node.detail}</span>
      {level === "card" && (
        <span className="tv-chips">
          {related.slice(0, 2).map(({ node, role }) => (
            <span className="tv-clip tv-meta" title={role ? `${role} ${node.name}` : node.name} key={node.id + role}>
              {role} {node.name}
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

/** `inert`: something covers it, so nothing in it takes the focus. */
export function CanvasRegion({ chat, chatOverlay = false, inert = false, children }) {
  return (
    <div className="tv-plane" data-chat-overlay={chatOverlay || undefined} {...(inert && { inert: "" })}>
      <style>{css}</style>
      {children}
      {chat && <div className="tack-chat">{chat}</div>}
    </div>
  );
}

export function Canvas({
  nodes,
  links = [],
  groups,
  loops = [],
  flow = false,
  horizontal = false,
  showLegend = true,
  renderRow,
  preview,
  selected,
  highlight = selected,
  select,
  open,
  full,
  references,
  menuItems,
}) {
  const [menu, setMenu] = useState(null);
  const closeMenu = React.useCallback(() => setMenu(null), []);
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
    const mapped = nodes.map((n) => ({
      ...n,
      chipWidth:
        Math.ceil(context.measureText(n.name).width + context.measureText(n.progress?.label ?? "").width) +
        (n.cls || n.kind === "run" ? 50 : 32) +
        (n.progress?.label ? 30 : 0),
    }));
    const result = horizontal ? ranksHorizontal(mapped, width, height) : ranks(mapped, width, height);
    if (loops.length && result.k >= 0.6 && layered(result.rows, result.k, width, new Map(), loops, flow).h + 100 > height)
      result.k = 0.55;
    return result;
  }, [nodes, groups, width, height, loops, flow, horizontal]);
  const [frameAll, setFrameAll] = useState(false);
  const k = camera?.k ?? (selected && !groups && !flow && !frameAll ? 1 : Math.max(0.1, graph.k));
  const overview = k < 0.6,
    level = overview ? "overview" : k > 1.4 ? "card" : "node";
  const [heights, measure] = useState(new Map());
  useLayoutEffect(() => {
    if (groups || level !== "card") return;
    const observer = new ResizeObserver((entries) => {
      measure((previous) => {
        const next = new Map(previous);
        for (const entry of entries) next.set(/** @type {HTMLElement} */ (entry.target).dataset.id, entry.borderBoxSize[0].blockSize);
        return next;
      });
    });
    for (const button of buttons.current.values()) observer.observe(button);
    return () => observer.disconnect();
  }, [level, groups, nodes]);
  const place = (zoom) =>
    groups
      ? lanes(groups, zoom, width)
      : horizontal
        ? layeredHorizontal(graph.rows, zoom, width, heights)
        : layered(graph.rows, zoom, width, heights, loops, flow);
  const scene = place(k);
  const frames = /** @type {any[] | undefined} */ ("frames" in scene ? scene.frames : undefined);
  const positions = new Map(scene.nodes.map((n) => [n.id, n]));
  const focus = positions.get(selected);
  const origin = focus && !frameAll && !groups && !overview ? center(focus) : { x: scene.w / 2, y: scene.h / 2 };
  const reserve = groups ? 0 : full ? (horizontal ? 112 : 0) : 112;
  const centered = (size.h - reserve - scene.h) / 2;
  const top = focus && scene.h + reserve <= size.h ? centered + (full ? 0 : 16) : (size.h - reserve) / 2 - origin.y;
  const laneTop = full ? 54 : 18;
  const chips = (s) => ({ x: (size.w - s.w) / 2, y: Math.max(8, (size.h - reserve - s.h) / 2) });
  const offset = camera ?? {
    x: groups ? 16 : overview ? chips(scene).x : size.w / 2 - origin.x,
    y: groups ? laneTop : overview ? chips(scene).y : top,
  };
  const related = references ?? connections(scene.nodes, links);
  const active = hover ?? highlight;
  const line = useMemo(() => (active && !groups && !flow ? lineage(links, active) : null), [links, active, groups, flow]);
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
    const framed = chips(nextScene);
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
    <>
      {menu && <ContextMenu anchor={menu} items={menuItems(menu.node)} close={closeMenu} />}
      {!groups && showLegend && <Legend />}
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
            transform: `translate(${Math.round(offset.x)}px,${Math.round(offset.y)}px)`,
          }}
        >
          {frames?.map((f) => (
            <LoopFrame key={f.until} frame={f} open={open} />
          ))}
          {!groups && (
            <Edges
              links={links}
              positions={positions}
              overview={overview}
              line={line}
              flow={flow}
              frames={frames}
              horizontal={horizontal}
            />
          )}
          {scene.nodes
            .filter((n) => n.parallel)
            .flatMap((n) =>
              [8, 4].map((delta) => (
                <div
                  key={n.id + delta}
                  className="tv-sheet"
                  data-progress={n.progress.tone}
                  style={{ ...paint(n.progress), left: n.x + delta, top: n.y + delta, width: n.w, height: n.h }}
                />
              )),
            )}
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
              data-level={level}
              data-progress={n.progress?.tone}
              data-rank={n.rank}
              aria-label={n.name}
              title={n.name}
              data-faded={!!line && !line.nodes.has(n.id)}
              style={{
                ...paint(n.progress),
                left: n.x,
                top: n.y,
                width: n.w,
                height: !groups && level === "card" ? "auto" : n.h,
              }}
              aria-pressed={highlight === n.id}
              aria-haspopup={menuItems && "menu"}
              aria-expanded={menuItems && menu?.node.id === n.id}
              onContextMenu={menuItems && ((event) => {
                event.preventDefault();
                setHover(null);
                setMenu({ node: n, label: n.name, trigger: event.currentTarget, x: event.clientX, y: event.clientY });
              })}
              onFocus={(event) => {
                if (!event.currentTarget.matches(":focus-visible")) return;
                if (
                  n.x + offset.x < 0 ||
                  n.y + offset.y < 0 ||
                  n.x + offset.x + n.w > size.w ||
                  n.y + offset.y + n.h > size.h
                )
                  move({ width, height, k, x: size.w / 2 - center(n).x, y: size.h / 2 - center(n).y });
              }}
              onMouseEnter={() => setHover(n.id)}
              onMouseLeave={() => setHover(null)}
              onClick={(e) => {
                if (e.detail && dragged.current) return;
                if (select && e.detail === 1) select(n.id);
                else open(n.id);
              }}
            >
              {n.placeholder ? (
                n.placeholder
              ) : groups ? (
                overview ? (
                  <span className="tv-row" style={{ width: "100%" }}>
                    <span className="tv-clip tv-grow">{n.name}</span>
                    <State value={n.progress} />
                  </span>
                ) : (
                  <>
                    {renderRow(n)}
                    <State value={n.progress} />
                  </>
                )
              ) : (
                <NodeContent flow={flow} node={n} level={level} preview={preview} related={related.get(n.id)} />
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
    </>
  );
}

function LoopFrame({ frame, open }) {
  const { iterations, until, max_iters } = frame;
  const last = iterations.at(-1),
    running = last?.status === "running";
  const summary = last?.forced_exit
    ? "stopped at max " + max_iters
    : running
      ? "iteration " + last.index + " of ≤ " + max_iters
      : iterations.length + " iterations";
  return (
    <section className="tv-loop" data-loop={until} style={{ left: frame.x, top: frame.y, width: frame.w, height: frame.h }}>
      <svg width="100%" height="100%">
        <rect
          x="1"
          y="1"
          width={frame.w - 2}
          height={frame.h - 2}
          rx="14"
          stroke="var(--tack-muted)"
          strokeWidth="1.25"
          strokeDasharray="5 4"
          fill="var(--tack-paper)"
          fillOpacity=".85"
        />
      </svg>
      <button onPointerDown={(e) => e.stopPropagation()} onClick={() => open("loop:" + until)}>
        <span className="tv-row">
          <Icon name="repeat" />
          <b className="tv-clip">Repeat until {until}</b>
          <span className="tv-grow" />
          <span
            style={{
              color: last?.forced_exit ? "var(--tack-you-text)" : running ? "var(--tack-partial-text)" : "var(--tack-muted)",
            }}
          >
            {summary}
          </span>
        </span>
        <span className="tv-row">
          <span className="tv-ticks">
            {iterations.slice(-30).map((i) => (
              <i key={i.index} data-status={i.status} />
            ))}
          </span>
          {iterations.length > 30 && "+" + (iterations.length - 30)}
          <span className="tv-meta">
            {iterations.filter((i) => i.status === "completed").length} done{running ? " · 1 running" : ""}
          </span>
        </span>
      </button>
    </section>
  );
}
