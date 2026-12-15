// Research read models and inspectors, bundled by scripts/plugin-viewers/build.mjs.
import { marked } from "marked";
import { Canvas, CanvasRegion, connections } from "../../../scripts/plugin-viewers/canvas.jsx";
import {
  Pane,
  ContextBar,
  Inspector,
  Section,
  LinkRow,
  Log,
  Table,
  Tabs,
  EmptyState,
  ErrorBar,
  IconButton,
  Pill,
  Step,
  family,
  tone,
} from "../../../scripts/plugin-viewers/parts.jsx";

const { useState, useEffect, useRef, useMemo } = React;
const rows = [
  ["Goal", "Roadmap"],
  ["Plan"],
  ["Hypothesis"],
  ["Todo", "Milestone"],
  ["Decision"],
  ["run"],
  ["Observation", "Finding", "Literature", "Note"],
  ["Report"],
  ["Manuscript"],
];
const order = rows.flat();
function position(cls) {
  const rank = rows.findIndex((row) => row.includes(cls));
  return {
    rank: rank < 0 ? rows.length : rank,
    order: order.indexOf(cls),
    group: rank === 6 ? "Evidence · Notes" : (rows[rank]?.join(" · ") ?? cls),
  };
}
const ENDPOINT = "api/tack/research";
const POLL_MS = 10000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
async function read(url, signal) {
  const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Research service returned ${response.status}`);
  return data;
}
function useJson(url, revision) {
  const [state, set] = useState({});
  useEffect(() => {
    if (!url) return undefined;
    const controller = new AbortController();
    read(url, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) set({ url, data });
      },
      (error) => {
        if (!controller.signal.aborted) set({ url, error: error.message });
      },
    );
    return () => controller.abort();
  }, [url, revision]);
  return state.url === url ? state : {};
}
const query = (params) => `${ENDPOINT}?${new URLSearchParams(params)}`;
function age(at) {
  const ms = Date.now() - Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return "";
  const m = Math.round(ms / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}
function span(from, to) {
  const ms = Date.parse(to ?? "") - Date.parse(from ?? "");
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  return s < 60
    ? `${s}s`
    : s < 3600
      ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
      : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
}
const taskName = (task) => task.label || task.task_id || task.id || task.name || "task";
const tasksOf = (journal) => journal?.workflow?.task_configs ?? [];

/** The run a molab ref names, if it names one: `molab:experiment/<e>/run/<r>[/execution/<x>]`. */
const runOfRef = (ref) => ref.match(/^molab:experiment\/[^/]+\/run\/([^/]+)/)?.[1];

/**
 * The canvas graph: every document, every run a document cites, and every
 * run the session started or that is still going. A run node is the run's
 * latest attempt; its other attempts open inside it.
 */
function buildGraph(notes, edges, executions, mine) {
  const byRun = new Map();
  for (const row of executions) byRun.set(row.run, [...(byRun.get(row.run) ?? []), row]);
  const runId = (run) => `run:${run}`;
  const docs = new Set(notes.map((n) => n.relPath));
  const links = [];
  const cited = new Set();
  for (const e of edges) {
    if (!docs.has(e.source) || e.source === e.target) continue;
    if (e.kind === "document" && docs.has(e.target)) links.push({ from: e.source, to: e.target, role: e.role });
    const run = e.kind === "ref" ? runOfRef(e.target) : undefined;
    if (run !== undefined && byRun.has(run)) {
      cited.add(run);
      links.push({ from: e.source, to: runId(run), role: e.role });
    }
  }
  const nodes = notes.map((n) => ({
    id: n.relPath,
    kind: "doc",
    ...position(n.cls),
    name: n.name,
    detail: n.title || n.relPath,
    cls: n.cls || "Note",
    status: n.status,
    note: n,
  }));
  for (const [run, rows] of byRun) {
    const attempts = rows.toSorted((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")));
    const live = attempts.some((a) => !TERMINAL.has(a.status));
    if (!cited.has(run) && !live && !mine.has(run)) continue;
    const latest = attempts[0];
    nodes.push({
      id: runId(run),
      kind: "run",
      ...position("run"),
      name: latest.runName || run,
      status: latest.status,
      attempts,
      latest,
      mine: mine.has(run),
    });
  }
  const seen = new Set();
  const unique = links.filter((l) => {
    const key = [l.from, l.to].sort().join("\n") + l.role;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return { nodes, links: unique };
}
/** Journals of the run nodes, for their strips; a live run's is read again each poll. */
function useJournals(nodes, revision) {
  const [journals, setJournals] = useState({});
  const runs = nodes.filter((n) => n.kind === "run");
  const key = runs.map((n) => `${n.id}/${n.latest.execution}/${n.status}`).join("|");
  useEffect(() => {
    const controller = new AbortController();
    for (const n of runs) {
      if (journals[n.id]?.execution === n.latest.execution && TERMINAL.has(n.status) && journals[n.id].status === n.status)
        continue;
      read(query({ run: n.latest.run, execution: n.latest.execution }), controller.signal).then(
        (journal) => setJournals((all) => ({ ...all, [n.id]: { ...journal, execution: n.latest.execution } })),
        (error) => {
          if (!controller.signal.aborted) setJournals((all) => ({ ...all, [n.id]: { error: error.message } }));
        },
      );
    }
    return () => controller.abort();
  }, [key, revision]);
  return journals;
}

// Render Markdown as elements. Raw HTML stays inert.
function markdown(tokens, follow) {
  return tokens.map((t, i) => {
    const children = t.tokens ? markdown(t.tokens, follow) : t.text;
    switch (t.type) {
      case "space":
        return null;
      case "heading":
        return (
          <div key={i} className={t.depth === 1 ? "tv-title" : "tv-strong"}>
            {children}
          </div>
        );
      case "paragraph":
        return <p key={i}>{children}</p>;
      case "blockquote":
        return <blockquote key={i}>{children}</blockquote>;
      case "br":
        return <br key={i} />;
      case "strong":
        return <strong key={i}>{children}</strong>;
      case "em":
        return <em key={i}>{children}</em>;
      case "del":
        return <del key={i}>{children}</del>;
      case "code":
        return <pre key={i}>{t.text}</pre>;
      case "codespan":
        return <code key={i}>{t.text}</code>;
      case "link": {
        if (/^https?:\/\//i.test(t.href))
          return (
            <a key={i} href={t.href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        return follow(t.href, children, i);
      }
      case "list": {
        const Tag = t.ordered ? "ol" : "ul";
        return (
          <Tag key={i}>
            {t.items.map((item, j) => (
              <li key={j}>{markdown(item.tokens, follow)}</li>
            ))}
          </Tag>
        );
      }
      case "table": {
        const row = (cells) => cells.map((c) => markdown(c.tokens, follow));
        return <Table key={i} columns={row(t.header)} rows={t.rows.map(row)} />;
      }
      default:
        return children;
    }
  });
}

function plainText(body) {
  const text = (tokens) =>
    tokens
      .map((t) => {
        if (t.type === "list") return text(t.items);
        if (t.type === "table")
          return [t.header, ...t.rows]
            .flat()
            .map((c) => text(c.tokens))
            .join(" ");
        if (t.type === "html") return "";
        return (
          (t.tokens ? text(t.tokens) : (t.text ?? "")) +
          (t.type === "heading" || t.type === "paragraph" || t.type === "list_item" || t.type === "br" ? " " : "")
        );
      })
      .join("");
  return text(marked.lexer(body)).replace(/\s+/g, " ").trim();
}

function Preview({ node, revision }) {
  const { data } = useJson(query({ note: node.id }), revision);
  return useMemo(() => plainText(data?.body || node.detail), [data, node.detail]);
}

function Document({ node, revision, open, nodes, children, ...props }) {
  const { data, error } = useJson(query({ note: node.id }), revision);
  function follow(href, content, key) {
    const base = new URL(node.id, location.origin);
    if (!URL.canParse(href, base)) return content;
    const path = new URL(href, base).pathname.slice(1);
    const target = nodes.find((n) => n.id === path || n.id === href);
    return target ? (
      <button key={key} onClick={() => open(target.id)}>
        {content}
      </button>
    ) : (
      content
    );
  }
  return (
    <Inspector
      {...props}
      title={node.name}
      label={node.cls}
      color={family(node.cls)}
      status={node.status}
      meta={[node.id, age(node.note.updatedAt)].filter(Boolean).join(" · ")}
    >
      <Section>
        {error ? (
          <ErrorBar message={error} />
        ) : (
          <article>{data ? markdown(marked.lexer(data.body), follow) : "Loading…"}</article>
        )}
      </Section>
      {children}
    </Inspector>
  );
}

function Output({ base, stream, revision, live }) {
  const assets = stream === "assets";
  const { data, error } = useJson(assets ? query({ ...base, stream, offset: 0 }) : null, revision);
  const [log, setLog] = useState("");
  const [failure, fail] = useState("");
  const offset = useRef(0);
  useEffect(() => {
    if (assets) return;
    const controller = new AbortController();
    async function tail() {
      let chunk;
      do {
        chunk = await read(
          query({ ...base, stream: stream === "run.log" ? "run" : stream, offset: offset.current }),
          controller.signal,
        );
        offset.current = chunk.nextOffset;
        setLog((previous) => (previous + chunk.text).slice(-60000));
      } while (!chunk.eof);
      fail("");
    }
    tail().catch((e) => {
      if (!controller.signal.aborted) fail(e.message);
    });
    return () => controller.abort();
  }, [revision]);
  if (failure || error) return <ErrorBar message={failure || error} />;
  if (!assets) return <Log live={live}>{log || "No output yet."}</Log>;
  if (!data?.assets.length) return <div className="tv-meta">{data ? "No assets recorded." : "Loading…"}</div>;
  return (
    <Table
      columns={["Asset", "Task", "Type", "Size"]}
      rows={data.assets.map((a) => [a.title || a.ref, a.task, a.mediaType, a.size == null ? "—" : a.size + " B"])}
    />
  );
}

function Task({ task }) {
  const [expanded, toggle] = useState(false);
  const running = task.status === "running";
  const outputs =
    task.outputs && typeof task.outputs === "object" ? Object.entries(task.outputs) : [["Output", task.outputs]];
  const rows = [
    ["Status", task.status],
    ["Executor", task.executor],
    ["Reason", task.reason],
    ...outputs,
    ["Preview", task.output_preview],
  ]
    .filter(([, v]) => v != null)
    .map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
  return (
    <>
      <button className="tv-line" data-current={running} aria-expanded={expanded} onClick={() => toggle(!expanded)}>
        <Step status={task.status} />
        <span className="tv-mono tv-grow tv-clip">{taskName(task)}</span>
        <span className="tv-meta">
          {span(task.started_at, task.finished_at || (running ? new Date().toISOString() : undefined))}
        </span>
      </button>
      {expanded && <Table columns={["Field", "Value"]} rows={rows} />}
      {task.error && <ErrorBar message={task.error} />}
    </>
  );
}

function Run({ node, revision, journal, children, ...props }) {
  const [id, choose] = useState("");
  const attempt = node.attempts.find((a) => a.execution === id) ?? node.latest;
  const [stream, setStream] = useState("run.log");
  const live = !TERMINAL.has(attempt.status);
  const base = { run: attempt.run, execution: attempt.execution };
  const latest = attempt === node.latest;
  const history = useJson(latest ? null : query(base), live ? revision : 0);
  const current = latest ? journal : history.data;
  const tasks = tasksOf(current);
  const count = node.attempts.length;
  const number = count - node.attempts.indexOf(attempt);
  const attemptLabel = `attempt ${number} of ${count}`;
  return (
    <Inspector
      {...props}
      label="Run"
      status={attempt.status}
      mono
      title={`${attempt.experimentName || attempt.experiment} / ${node.name}`}
      meta={
        <>
          {count === 1 ? (
            attemptLabel
          ) : (
            <select aria-label="Attempt" value={attempt.execution} onChange={(e) => choose(e.target.value)}>
              {node.attempts.map((a, i) => (
                <option key={a.execution} value={a.execution}>
                  attempt {count - i} of {count} · {a.execution}
                </option>
              ))}
            </select>
          )}
          {attempt.backend && " · " + attempt.backend}
          {attempt.startedAt && " · started " + age(attempt.startedAt) + " ago"}
        </>
      }
    >
      {attempt.errorMessage && <ErrorBar message={attempt.errorMessage} />}
      <Section label="Journal">
        {history.error || current?.error ? (
          <ErrorBar message={history.error || current.error} />
        ) : tasks.length ? (
          tasks.map((t) => <Task key={attempt.execution + taskName(t)} task={t} />)
        ) : current ? (
          "No tasks yet."
        ) : (
          "Loading…"
        )}
      </Section>
      <Section label="Output">
        <Tabs tabs={["run.log", "stdout", "stderr", "assets"]} value={stream} onChange={setStream} />
        <Output key={attempt.execution + stream} base={base} stream={stream} revision={live ? revision : 0} live={live} />
      </Section>
      {children}
    </Inspector>
  );
}

export function Research({ sessionId, sessionRevision, screen, inputActions, chat }) {
  const [revision, refresh] = useState(0);
  const [selected, select] = useState("");
  const [filter, setFilter] = useState("");
  const [filtering, toggle] = useState(false);
  const documents = useJson(query({ graph: "1" }), revision);
  const runs = useJson(query({ runs: "1" }), revision);
  const session = useJson(sessionId ? query({ session: sessionId }) : null, `${revision}/${sessionRevision}`);
  const graph = useMemo(
    () =>
      buildGraph(
        documents.data?.notes ?? [],
        documents.data?.edges ?? [],
        runs.data?.executions ?? [],
        new Set(session.data?.executions.map((e) => e.run)),
      ),
    [documents.data, runs.data, session.data],
  );
  const journals = useJournals(graph.nodes, revision);
  const nodes = graph.nodes.map((n) => {
    if (n.kind !== "run") return n;
    const tasks = tasksOf(journals[n.id]);
    const done = tasks.filter((t) => tone(t.status) === "success").length;
    return {
      ...n,
      tasks,
      detail: [tasks.length && `${done} of ${tasks.length} tasks`, age(n.latest.startedAt)].filter(Boolean).join(" · "),
    };
  });
  const live = nodes.filter((n) => n.kind === "run" && !TERMINAL.has(n.status));
  const headline = live.find((n) => n.mine) ?? live[0];
  useEffect(() => {
    if (!live.length) return;
    const timer = setInterval(() => {
      if (!document.hidden) refresh((n) => n + 1);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [live.length]);
  const visible = nodes.filter((n) => !filter || (n.cls ?? n.kind) === filter);
  const byId = new Map(visible.map((n) => [n.id, n]));

  const node = byId.get(selected);
  const references = connections(nodes, graph.links);
  const related = references.get(selected) ?? [];
  // Place the selected document between its sources and the work it informs.
  const links = node ? related.map((r) => r.link) : graph.links.filter((l) => byId.has(l.from) && byId.has(l.to));
  const neighbors = new Map(
    related.map(({ node: neighbor, role }) => [
      neighbor.id,
      { ...neighbor, rank: role === "gates" || neighbor.rank > node.rank ? 2 : 0 },
    ]),
  );
  const displayed = node ? [{ ...node, rank: 1 }, ...neighbors.values()] : visible;
  const open = (id) => {
    if (!byId.has(id)) setFilter("");
    select(id);
  };
  const close = () => select("");
  const docs = nodes.filter((n) => n.kind === "doc").length;
  const count = nodes.length - docs;
  const project = documents.data?.scope;
  const error = documents.error || runs.error || session.error;
  const run = node?.kind === "run";
  const Detail = run ? Run : Document;
  function reference() {
    const ref = run ? `molab:experiment/${node.latest.experiment}/run/${node.latest.run}` : node.id;
    inputActions.insertText(ref + " ", inputActions.captureInsertion());
  }
  const screenButton = (
    <IconButton
      icon={screen.full ? "minimize" : "maximize"}
      label={screen.full ? "Back beside the chat" : "Full screen"}
      onClick={screen.toggle}
    />
  );
  return (
    <Pane full={screen.full} close={node && close}>
      <ContextBar
        name={project}
        meta={`${docs} docs · ${count} ${count === 1 ? "run" : "runs"}`}
        status={
          headline && (
            <button className="tv-clip" onClick={() => open(headline.id)}>
              <Pill status={headline.status}>
                {headline.name} {headline.status}
              </Pill>
            </button>
          )
        }
      >
        {filtering && (
          <select
            aria-label="Filter by class"
            value={filter}
            onChange={(e) => {
              close();
              setFilter(e.target.value);
            }}
          >
            <option value="">All classes</option>
            {[...new Set(nodes.map((n) => n.cls ?? n.kind))].sort().map((cls) => (
              <option key={cls}>{cls}</option>
            ))}
          </select>
        )}
        <IconButton
          icon="filter"
          label="Filter"
          aria-pressed={filtering}
          onClick={() => {
            toggle(!filtering);
            setFilter("");
          }}
        />
        <IconButton icon="refresh" label="Refresh" onClick={() => refresh((n) => n + 1)} />
        {!node && screen.full && screenButton}
      </ContextBar>
      {error && <ErrorBar message="Cannot read the Molab project." details={error} />}
      <div className="tv-body">
        {!error && (
          <CanvasRegion chat={chat}>
            {visible.length ? (
              <Canvas
                references={references}
                preview={(n) => (n.kind === "doc" ? <Preview node={n} revision={revision} /> : n.detail)}
                nodes={displayed}
                links={links}
                selected={node?.id}
                open={open}
                full={screen.full}
                docked={!!chat}
              />
            ) : (
              <EmptyState>
                {!documents.data
                  ? "Loading…"
                  : filter
                    ? "No matching documents or runs."
                    : "No knowledge documents or runs in this project."}
              </EmptyState>
            )}
          </CanvasRegion>
        )}
        {!error && node && (
          <Detail
            key={node.id}
            node={node}
            revision={revision}
            close={close}
            open={open}
            nodes={nodes}
            journal={journals[node.id]}
            actions={
              <>
                {inputActions && <IconButton icon="chat" label="Reference in chat" onClick={reference} />}
                {screenButton}
              </>
            }
          >
            <Section label={run ? "Knowledge from this run" : "Linked"}>
              {related.length === 0 && <span className="tv-meta">No links yet.</span>}
              {related.map(({ node: target, role }) => {
                return (
                  <LinkRow
                    key={target.id + role}
                    name={target.name}
                    role={role}
                    icon={target.kind === "run" ? "terminal" : "document"}
                    onClick={() => open(target.id)}
                  />
                );
              })}
            </Section>
          </Detail>
        )}
      </div>
    </Pane>
  );
}
