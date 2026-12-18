import { RunFrame, openRun, runPage } from "./run.jsx";
import { quoteEdit, reference } from "./reference.ts";
import { planSegments } from "./plan.ts";
import { citations } from "../../../scripts/plugin-viewers/graph.ts";
import { runState } from "../../../scripts/plugin-viewers/state.ts";
// Research read models and inspectors, bundled by scripts/plugin-viewers/build.mjs.
import { useJson } from "../../../scripts/plugin-viewers/data.js";
import { query as requestUrl } from "../../../scripts/plugin-viewers/format.ts";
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
  Table,
  EmptyState,
  ErrorBar,
  IconButton,
  Reference,
  Pill,
} from "../../../scripts/plugin-viewers/parts.jsx";

const { useState, useEffect, useMemo } = React;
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
/** The run a molab ref names, if it names one: `molab:experiment/<e>/run/<r>[/execution/<x>]`. */
const runOfRef = (ref) => ref.match(/^molab:experiment\/[^/]+\/run\/([^/]+)/)?.[1];

/**
 * The canvas graph: every document, every run a document cites, and every
 * run the session started or that is still going. A run node is the run's
 * latest attempt; its other attempts open inside it.
 */
function buildGraph(notes, edges, executions, mine, showRuns) {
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
    if (!showRuns && !cited.has(run) && !live && !mine.has(run)) continue;
    const latest = attempts[0];
    nodes.push({
      id: runId(run),
      kind: "run",

      name: latest.runName || run,
      status: latest.status,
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
      case "html":
        // A comment (such as a Plan's segment marker) renders as nothing; other raw HTML shows as its text.
        return /^\s*<!--[\s\S]*-->\s*$/u.test(t.text) ? null : t.text;
      default:
        return children;
    }
  });
}

/** A segmented Plan: the newest segment open, the earlier ones folded under their heading and provenance. */
function PlanBody({ narrative, follow }) {
  const segments = planSegments(narrative);
  if (segments.length === 1) return <article>{markdown(marked.lexer(narrative), follow)}</article>;
  return segments.map((segment, i) => {
    const title = /^#{1,6}[ \t]+(.+?)[ \t#]*$/mu.exec(segment.body)?.[1] ?? `Segment ${segment.n}`;
    const meta = [segment.at && age(segment.at), segment.by].filter(Boolean).join(" · ");
    return (
      <details key={segment.n} className="tv-plan-segment" open={i === segments.length - 1}>
        <summary>
          <span className="tv-strong">{segment.n}. {title}</span>
          {meta && <span className="tv-meta"> {meta}</span>}
        </summary>
        <article>{markdown(marked.lexer(segment.body), follow)}</article>
      </details>
    );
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
          data ? (node.cls === "Plan" ? <PlanBody narrative={data.narrative} follow={follow} /> : <article>{markdown(marked.lexer(data.narrative), follow)}</article>) : <article>Loading…</article>
        )}
      </Section>
      {children}
    </Inspector>
  );
}

export function Research({
  sessionId,
  tabActions,
  revision: sessionRevision,
  full,
  toggle: toggleScreen,
  useInput,
  inputActions,
  focusComposer,
  chat,
}) {
  const [revision, refresh] = useState(0);
  const [highlight, highlightRun] = useState("");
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
        filter === "run",
      ),
    [documents.data, runs.data, session.data, filter],
  );
  const nodes = graph.nodes.map((n) => n.kind === "run" ? {
    ...n, progress: runState(n.status, []), detail: [n.latest.experimentName, age(n.latest.startedAt)].filter(Boolean).join(" · "),
  } : n);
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
    const target = nodes.find(n=>n.id===id);
    highlightRun("");
    if (full && target?.kind==="run") {
      openRun(tabActions, runPage(target));
      return;
    }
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
  const close = () => { select(""); highlightRun(""); };
  const docs = nodes.filter((n) => n.kind === "doc").length;
  const count = nodes.length - docs;
  const project = documents.data?.scope;
  const error = documents.error || runs.error || session.error;
  const run = node?.kind === "run";

  const screenButton = (
    <IconButton
      icon={full ? "minimize" : "maximize"}
      label={full ? "Back beside the chat" : "Full screen"}
      onClick={toggleScreen}
    />
  );
  return (
    <Pane full={full} close={(node || highlight) && close}>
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
            {[...new Set([...nodes.map((n) => n.cls ?? n.kind), ...(runs.data?.executions.length ? ["run"] : [])])].sort().map((cls) => (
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
                highlight={highlight || node?.id}
                selected={node?.id}
                select={(id) => {
                  if (nodes.find(n=>n.id===id)?.kind === "run") highlightRun(id);
                  else open(id);
                }}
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
        {!error && run && <RunFrame page={runPage(node)} close={close} expand={(frame, search) => {
          if (!full) toggleScreen({currentTarget: frame});
          openRun(tabActions, runPage(node), search);
          close();
        }}/>}
        {!error && node && !run && (
          <Document
            key={node.id}
            node={node}
            revision={revision}
            close={close}
            open={open}
            nodes={nodes}
            actions={
              <>
                <Reference onClick={() => quoteInChat(node)} />
                {screenButton}
              </>
            }
          >
            <Section label="Linked">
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
          </Document>
        )}
      </div>
    </Pane>
  );
}
