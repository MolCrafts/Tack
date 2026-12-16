import { quoteEdit, reference } from "./reference.ts";
import { citations } from "../../../scripts/plugin-viewers/graph.ts";
import { runState } from "../../../scripts/plugin-viewers/state.ts";
// Research read models and inspectors, bundled by scripts/plugin-viewers/build.mjs.
import { read, useJson } from "../../../scripts/plugin-viewers/data.js";
import { query as requestUrl, duration } from "../../../scripts/plugin-viewers/format.ts";
import { plainText } from "../../../scripts/plugin-viewers/markdown.js";
import { marked } from "marked";
import { Canvas, CanvasRegion, connections } from "../../../scripts/plugin-viewers/canvas.jsx";
import {
  Select,
  Pane,
  ContextBar,
  Inspector,
  Section,
  LinkRow,
  relationLabel,
  Log,
  Table,
  Tabs,
  EmptyState,
  ErrorBar,
  IconButton,
  Reference,
  Pill,
  Step,
  tone,
} from "../../../scripts/plugin-viewers/parts.jsx";

const { useState, useEffect, useRef, useMemo } = React;
const ENDPOINT = "api/tack/research";
const POLL_MS = 10000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const query = (params) => requestUrl(ENDPOINT, params);
function age(at) {
  const ms = Date.now() - Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return "";
  const m = Math.round(ms / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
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
    if (!docs.has(e.source)) continue;
    if (e.kind === "document" && docs.has(e.target)) links.push({ from: e.source, to: e.target, role: relationLabel(e.role) });
    const run = e.kind === "ref" ? runOfRef(e.target) : undefined;
    if (run !== undefined && byRun.has(run)) {
      cited.add(run);
      links.push({ from: e.source, to: runId(run), role: relationLabel(e.role) });
    }
  }
  const nodes = notes.map((n) => ({
    id: n.relPath,
    kind: "doc",
    verdict: n.verdict,
    items: n.items,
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

      name: latest.runName || run,
      status: latest.status,
      attempts,
      latest,
      mine: mine.has(run),
    });
  }
  const seen = new Set();
  const unique = links.filter((l) => {
    const key = [l.from, l.to].join("\n") + l.role;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return citations(nodes, unique);
}
/** Journals of the run nodes, for their task counts; a live run's is read again each poll. */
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

function Preview({ node, revision }) {
  const { data } = useJson(query({ note: node.id }), revision);
  return useMemo(() => plainText(data?.narrative || node.detail), [data, node.detail]);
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

      status={node.note.verdict ?? node.status}
      meta={[node.id, age(node.note.updatedAt)].filter(Boolean).join(" · ")}
    >
      <Section>
        {error ? (
          <ErrorBar message={error} />
        ) : (
          <article>{data ? markdown(marked.lexer(data.narrative), follow) : "Loading…"}</article>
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
          {task.started_at && (running || task.finished_at) && duration(task.started_at, task.finished_at)}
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
            <Select aria-label="Attempt" value={attempt.execution} onChange={(e) => choose(e.target.value)}>
              {node.attempts.map((a, i) => (
                <option key={a.execution} value={a.execution}>
                  attempt {count - i} of {count} · {a.execution}
                </option>
              ))}
            </Select>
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

export function Research({
  sessionId,
  revision: sessionRevision,
  full,
  toggle: toggleScreen,
  useInput,
  inputActions,
  focusComposer,
  chat,
}) {
  const [revision, refresh] = useState(0);
  const [selected, select] = useState("");
  const [filter, setFilter] = useState("");
  const [filtering, toggle] = useState(false);
  const documents = useJson(query({ graph: "1" }), revision);
  const runs = useJson(query({ runs: "1" }), revision);
  const session = useJson(
    sessionId ? query({ session: sessionId }) : null,
    useMemo(() => [revision, sessionRevision], [revision, sessionRevision]),
  );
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
      progress: runState(n.status, tasks),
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
    related.map(({ node: neighbor, link }) => [neighbor.id, { ...neighbor, rank: link.to === node.id ? 2 : 0 }]),
  );
  const displayed = node ? [{ ...node, rank: 1 }, ...neighbors.values()] : visible;
  const open = (id) => {
    if (!byId.has(id)) setFilter("");
    select(id);
  };
  const input = useInput((state) => state);
  function quoteInChat(target) {
    const span = inputActions.captureInsertion();
    if (span.draftRev !== input.draftRev) return;
    const edit = quoteEdit(target, input, span);
    if ("draft" in edit) inputActions.setDraft(edit.draft);
    else if (!inputActions.insertText(edit.text, span)) return;
    focusComposer();
  }
  const close = () => select("");
  const docs = nodes.filter((n) => n.kind === "doc").length;
  const count = nodes.length - docs;
  const project = documents.data?.scope;
  const error = documents.error || runs.error || session.error;
  const run = node?.kind === "run";
  const Detail = run ? Run : Document;
  const screenButton = (
    <IconButton
      icon={full ? "minimize" : "maximize"}
      label={full ? "Back beside the chat" : "Full screen"}
      onClick={toggleScreen}
    />
  );
  return (
    <Pane full={full} close={node && close}>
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
          <Select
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
          </Select>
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
        {!node && full && screenButton}
      </ContextBar>
      {error && <ErrorBar message="Cannot read the Molab project." details={error} />}
      <div className="tv-body">
        {!error && (
          <CanvasRegion chat={chat}>
            {visible.length ? (
              <Canvas
                references={references}
                menuItems={(n) => [
                  { label: "Quote in chat", icon: "text-quote", action: () => quoteInChat(n) },
                  { label: "Open", icon: "document", action: () => open(n.id) },
                  { label: "Copy reference", icon: "copy", action: () => navigator.clipboard.writeText(reference(n)) },
                ]}
                preview={(n) => (n.kind === "doc" ? <Preview node={n} revision={revision} /> : n.detail)}
                nodes={displayed}
                links={links}
                selected={node?.id}
                open={open}
                full={full}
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
                <Reference onClick={() => quoteInChat(node)} />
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
                    label={role}
                    icon={target.kind === "run" ? "Run" : target.cls}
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
