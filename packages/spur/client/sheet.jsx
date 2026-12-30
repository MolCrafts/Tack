// The inspector beside the page: the items of a stage, one item, or the logs of the run.
import { IconButton, Reference, Step, insertInChat } from "../../../scripts/plugin-viewers/parts.jsx";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import { byAttention, dependencyGraph } from "./layout.ts";
import { Mark } from "./marks.jsx";
import { rulingName, TONE_NAMES } from "./model.ts";
import { stamp } from "./strip.jsx";

const { useLayoutEffect, useMemo, useRef, useState } = React;

const PAGE = 50;

export function Sheet({ title, mono, meta, back, onBack, actions, close, children }) {
  const panel = useRef(null);
  useLayoutEffect(() => panel.current.focus({ preventScroll: true }), [title]);
  return (
    <aside ref={panel} tabIndex={-1} className="tv-inspector ad-sheet" aria-label={title}>
      <header>
        {back && <IconButton icon="back" label={`Back to ${back}`} onClick={onBack} />}
        <h2 className={mono ? "tv-mono" : undefined}>{title}</h2>
        {actions}
        <IconButton icon="close" label="Close" onClick={close} />
      </header>
      <div className="tv-scroll" key={title}>
        {meta && <div className="tv-meta">{meta}</div>}
        {children}
      </div>
    </aside>
  );
}

function Group({ label, children }) {
  return (
    <section aria-label={label}>
      {label && <h3 className="tv-label">{label}</h3>}
      <div className="ad-group">{children}</div>
    </section>
  );
}

/** The first of a long list, and more on request. */
function Paged({ items, children }) {
  const [limit, setLimit] = useState(PAGE);
  return (
    <>
      {items.slice(0, limit).map(children)}
      {items.length > limit && (
        <button type="button" className="ad-more" onClick={() => setLimit(limit + PAGE)}>
          Show {Math.min(PAGE, items.length - limit)} more of {items.length}
        </button>
      )}
    </>
  );
}

const NODE = { width: 114, height: 38, column: 134, row: 62, margin: 6 };
const EDGE_TONES = { blocked: "blocked", deciding: "deciding", merged: "merged" };

function Dependencies({ items, live, onItem }) {
  const { nodes, edges, left } = useMemo(() => dependencyGraph(items), [items]);
  if (nodes.length === 0) return null;
  const at = new Map(nodes.map(({ item, column, row }) => [item.slug, { item, x: NODE.margin + column * NODE.column, y: NODE.margin + row * NODE.row }]));
  const last = (key) => Math.max(...nodes.map((node) => node[key]));
  const width = last("column") * NODE.column + NODE.width + 2 * NODE.margin;
  const height = last("row") * NODE.row + NODE.height + 2 * NODE.margin;
  return (
    <section aria-label="Dependencies">
      <h3 className="tv-label">Dependencies</h3>
      <div className="ad-group ad-graph">
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Dependencies">
          {edges.map(({ from, to }) => {
            const [a, b] = [at.get(from), at.get(to)];
            const [x1, x2, y1, y2] = [a.x + NODE.width, b.x - 4, a.y + NODE.height / 2, b.y + NODE.height / 2];
            const way = `M${x1} ${y1} C${(x1 + x2) / 2} ${y1} ${(x1 + x2) / 2} ${y2} ${x2} ${y2}`;
            const tone = EDGE_TONES[a.item.tone] ?? "working";
            const flows = live && tone !== "merged";
            return (
              <g key={from + " " + to} className="ad-edge" data-tone={tone} data-live={flows || undefined}>
                <path d={way} />
                <polygon points={`${x2 + 4},${y2} ${x2 - 2},${y2 - 3.2} ${x2 - 2},${y2 + 3.2}`} />
                {flows && (
                  <circle className="ad-spark" data-tone={tone} r="2.4">
                    <animateMotion dur="1.8s" begin="-0.1s" repeatCount="indefinite" path={way} />
                  </circle>
                )}
              </g>
            );
          })}
          {[...at.values()].map(({ item, x, y }) => (
            <g
              key={item.slug}
              className="ad-node"
              data-tone={item.tone}
              role="button"
              tabIndex={0}
              aria-label={`${item.slug}, ${item.stage}, ${TONE_NAMES[item.tone].toLowerCase()}${item.after.length > 0 ? `, after ${item.after.join(", ")}` : ""}`}
              onClick={() => onItem(item.slug)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                onItem(item.slug);
              }}
            >
              <title>{item.slug}</title>
              <rect x={x} y={y} width={NODE.width} height={NODE.height} rx="8" />
              <text className="ad-node-slug" x={x + 8} y={y + 16}>
                {item.slug.length > 15 ? `${item.slug.slice(0, 14)}…` : item.slug}
              </text>
              <text x={x + 8} y={y + 30}>
                {item.stage}
              </text>
            </g>
          ))}
        </svg>
        {left > 0 && <p className="tv-meta">{left} more are in the list below.</p>}
      </div>
    </section>
  );
}

/** What a lead ruled, the newest first, each with the question it answers. */
function Rulings({ label, rulings, onItem }) {
  if (rulings.length === 0) return null;
  return (
    <Group label={label}>
      <Paged items={rulings.map((ruling, i) => ({ ...ruling, i })).toReversed()}>
        {(ruling) => (
          <article key={ruling.i} className="ad-row ad-ruling">
            <header>
              <b>{rulingName(ruling)}</b>
              {onItem && (
                <button type="button" className="tv-mono" onClick={() => onItem(ruling.slug)}>
                  {ruling.slug}
                </button>
              )}
              <span className="tv-meta">{stamp(ruling.at)}</span>
            </header>
            {ruling.asked && <blockquote>{ruling.asked}</blockquote>}
            {ruling.text && <p>{ruling.text}</p>}
          </article>
        )}
      </Paged>
    </Group>
  );
}

/** What one lead answers for. */
export function AreaDetail({ area, onItem }) {
  return (
    <>
      <ItemList name="Items" items={area.items} onItem={onItem} />
      <Rulings label="What the lead ruled" rulings={area.rulings} onItem={onItem} />
    </>
  );
}

/** What the chief of staff reported, the newest first. */
export const Reports = ({ reports }) =>
  reports.map(({ at, text }) => (
    <Group key={at} label={stamp(at)}>
      <p className="ad-row ad-text">{text}</p>
    </Group>
  ));

export function ItemList({ name, items, all, live, onItem }) {
  return (
    <>
      {name === "Queue" && <Dependencies items={all} live={live} onItem={onItem} />}
      <Group label={`${name} (${items.length})`}>
        {items.length === 0 && <div className="ad-row tv-meta">No items here now.</div>}
        <Paged items={byAttention(items)}>
          {(item) => (
            <button key={item.slug} type="button" className="ad-row" onClick={() => onItem(item.slug)}>
              <Mark tone={item.tone} />
              <b className="tv-mono">{item.slug}</b>
              <span className="ad-said">{TONE_NAMES[item.tone]}</span>
              <span className="tv-meta tv-clip" title={item.hint}>
                {item.hint}
              </span>
            </button>
          )}
        </Paged>
      </Group>
    </>
  );
}

const Row = ({ label, mono, children }) => (
  <div className="ad-row">
    <span>{label}</span>
    <b className={mono ? "tv-mono" : undefined}>{children}</b>
  </div>
);

const CHIPS = { done: ["✓", "done"], running: ["●", "at work"], failed: ["✕", "failed"], skipped: ["–", "skipped"], pending: ["○", "not started"] };

function StepChips({ trail }) {
  return (
    <ul className="ad-chips" aria-label="Steps">
      {trail.map(({ title, status }) => (
        <li key={title} data-status={status}>
          <span aria-hidden="true">{CHIPS[status][0]}</span> {title}
          <span className="ad-said">, {CHIPS[status][1]}</span>
        </li>
      ))}
    </ul>
  );
}

export function ItemDetail({ item, live }) {
  const { tone, wait, gates, note, decision } = item;
  return (
    <>
      <Group>
        <Row label="State">
          <Mark tone={tone} />
          {TONE_NAMES[tone]}
        </Row>
        <Row label="Stage">{item.stage}</Row>
        {item.area && <Row label="Area">{item.area}</Row>}
        <Row label="Attempt">#{item.attempt}</Row>
        <Row label="Deps" mono>
          {item.after.join(", ") || "—"}
        </Row>
        {wait && live && (
          <Row label="Waits for">
            {wait.for ?? wait.why} · {duration(wait.since)}
          </Row>
        )}
        {gates.map(({ backend, ratio, than, target, met }) => (
          <Row key={backend + than} label={`Speed ${backend}`}>
            {met === false && <Mark tone="blocked" />}
            {ratio.toFixed(2)}× {than}
            {target !== undefined && `, ${met ? "meets" : "below"} ${target}×`}
          </Row>
        ))}
        {note && <Row label={tone === "deciding" ? "To decide" : "Note"}>{note}</Row>}
        {decision && <Row label="Decision">{decision}</Row>}
      </Group>
      {item.trail.length > 0 && (
        <Group>
          <StepChips trail={item.trail} />
        </Group>
      )}
      <Rulings label="From its lead" rulings={item.rulings} />
    </>
  );
}

export const ChatReference = ({ slug, inputActions }) => inputActions && <Reference onClick={() => insertInChat(inputActions, slug + " ")} />;

/** What the run said, newest first, the agents it started, and what it returned. With `phase`, only the agents of that phase of a pipeline. */
export function Logs({ run, phase, onPhase }) {
  const agents = (phase ? run.agents.filter((agent) => agent.phase === phase.phase) : run.agents).toReversed();
  return (
    <>
      {phase && (
        <Group label="Phases">
          {run.progress.phases.map((one) => (
            <button key={one.phase} type="button" className="ad-row" aria-current={one === phase || undefined} onClick={() => onPhase(one.phase)}>
              <Step status={one.status} />
              {one.phase}
            </button>
          ))}
        </Group>
      )}
      {!phase && (
        <Group label="What it said">
          {run.lines.length === 0 && <div className="ad-row tv-meta">Nothing yet.</div>}
          <Paged items={run.lines.map((line, i) => ({ ...line, i })).toReversed()}>
            {(line) => (
              <div key={line.i} className="ad-row ad-log">
                <span className="tv-mono">{line.at && stamp(line.at)}</span>
                <span>{line.text}</span>
              </div>
            )}
          </Paged>
        </Group>
      )}
      <Group label={`Agents (${agents.length})`}>
        {agents.length === 0 && <div className="ad-row tv-meta">None yet.</div>}
        <Paged items={agents}>
          {(agent) => (
            <div key={agent.seq} className="ad-row">
              <Step status={agent.outcome} />
              <b className="tv-mono">{agent.label}</b>
              <span className="tv-meta">{[agent.phase, duration(agent.startedAt, agent.endedAt)].filter(Boolean).join(" · ")}</span>
            </div>
          )}
        </Paged>
      </Group>
      {run.value !== undefined && (
        <Group label="Return value">
          <pre className="ad-value tv-mono">{JSON.stringify(run.value, null, 2)}</pre>
        </Group>
      )}
    </>
  );
}
