// Research Knowledge & Molab Runs Workbench — Left-to-Right smooth Bézier Citation Canvas,
// Liquid Glass Chat overlay, shared Mission-Control Index & TriageRail, and composable MolabRunCard.
import { RunFrame, openRun, runPage } from "./run.jsx";
import { quoteEdit, reference } from "./reference.ts";
import { TERMINAL } from "../src/session/statuses.ts";
import { planSegments } from "./plan.ts";
import { age, buildResearchModel, splitLineage } from "./model.ts";
import { MolabRunCard } from "./run-card.jsx";
import researchCss from "./research.css";
import { useJson } from "../../../scripts/plugin-viewers/data.js";
import { query as requestUrl } from "../../../scripts/plugin-viewers/format.ts";
import { plainText } from "../../../scripts/plugin-viewers/markdown.js";
import { marked } from "marked";
import { Canvas, CanvasRegion, connections } from "../../../scripts/plugin-viewers/canvas.jsx";
import {
  ContextBar,
  EmptyState,
  ErrorBar,
  IconButton,
  Inspector,
  LinkRow,
  Pane,
  Pill,
  Reference,
  Section,
  Select,
  Table,
  Tabs,
  TypeIcon,
} from "../../../scripts/plugin-viewers/parts.jsx";
import {
  MetricStrip,
  MissionHeader,
  MissionShell,
  RailCard,
  StreamTable,
  TriageRail,
  missionCss,
} from "../../../scripts/plugin-viewers/mission.jsx";

const { useState, useEffect, useMemo } = React;
const ENDPOINT = "api/tack/research";
const POLL_MS = 10000;
const VIEWS = ["Graph", "Index"];
const query = (params) => requestUrl(ENDPOINT, params);

// Render Markdown as elements. Raw HTML stays inert.
function markdown(tokens, follow) {
  return tokens.map((t, i) => {
    const children = t.tokens ? markdown(t.tokens, follow) : t.text;
    switch (t.type) {
      case "space":
        return null;
      case "heading": {
        const Tag = t.depth === 1 ? "h2" : "h3";
        return (
          <Tag key={i} className={t.depth === 1 ? "tv-title" : "tv-strong"} style={{ margin: "0 0 6px" }}>
            {children}
          </Tag>
        );
      }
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
          <span className="tv-strong">
            {segment.n}. {title}
          </span>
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
        <div className="rs-prose-card">
          {error ? (
            <ErrorBar message={error} />
          ) : data ? (
            node.cls === "Plan" ? (
              <PlanBody narrative={data.narrative} follow={follow} />
            ) : (
              <article>{markdown(marked.lexer(data.narrative), follow)}</article>
            )
          ) : (
            <article>Loading…</article>
          )}
        </div>
      </Section>
      {children}
    </Inspector>
  );
}

function ResearchTriage({ model, onOpenDoc, onOpenRunSide, onOpenRunTab, onQuote }) {
  return (
    <TriageRail ariaLabel="Research triage and active runs">
      {model.needsYou.length > 0 && (
        <RailCard label={`Needs Your Decision (${model.needsYou.length})`} meta="Open · Unsettled" tone="warning">
          {model.needsYou.slice(0, 4).map((item) => (
            <div key={item.id} className="mc-inset-box">
              <div className="mc-rail-head">
                <span className="tv-mono tv-strong tv-clip">{item.name}</span>
                <Pill status={item.verdict ?? item.status ?? "open"}>{item.cls}</Pill>
              </div>
              <div className="tv-meta">{item.detail}</div>
              <div className="tv-row" style={{ gap: 6 }}>
                <button type="button" className="mc-toolbar-btn" data-tone="accent" onClick={() => onOpenDoc(item.id)}>
                  Read &amp; Decide
                </button>
                <button type="button" className="mc-toolbar-btn" data-tone="neutral" onClick={() => onQuote(item)}>
                  Quote
                </button>
              </div>
            </div>
          ))}
        </RailCard>
      )}

      {model.activeRuns.slice(0, 2).map(({ node, citedBy }) => (
        <MolabRunCard
          key={node.id}
          node={node}
          citedBy={citedBy}
          onOpenSide={onOpenRunSide}
          onOpenTab={onOpenRunTab}
          onQuote={onQuote}
        />
      ))}

      <RailCard label="Study Progress">
        {model.counts.milestones > 0 && (
          <div className="mc-kv-row">
            <span>Milestones</span>
            <span className="tv-mono" data-tone={model.counts.missedMilestones > 0 ? "warning" : "success"}>
              {model.counts.metMilestones} / {model.counts.milestones} met
              {model.counts.missedMilestones > 0 ? ` · ${model.counts.missedMilestones} missed` : ""}
            </span>
          </div>
        )}
        {model.counts.hypotheses > 0 && (
          <div className="mc-kv-row">
            <span>Hypotheses</span>
            <span className="tv-mono" data-tone="accent">
              {model.counts.supportedHypotheses} supported · {model.counts.refutedHypotheses} refuted
            </span>
          </div>
        )}
        {model.counts.todoTotal > 0 && (
          <div className="mc-kv-row">
            <span>Todo checklist</span>
            <span className="tv-mono">
              {model.counts.todoDone} / {model.counts.todoTotal} done
            </span>
          </div>
        )}
        {model.recentFindings.map((f) => (
          <button
            key={f.id}
            type="button"
            className="mc-ticker-row"
            onClick={() => onOpenDoc(f.id)}
          >
            <span className="tv-mono tv-strong tv-clip">{f.name}</span>
            <span className="tv-meta mc-nowrap">Finding ›</span>
          </button>
        ))}
      </RailCard>
    </TriageRail>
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
  const [view, setView] = useState("Graph");
  const [highlight, highlightRun] = useState("");
  const [selected, select] = useState("");
  const [filter, setFilter] = useState("");
  const [facet, setFacet] = useState("all");
  const [filtering, toggle] = useState(false);

  const documents = useJson(query({ graph: "1" }), revision);
  const runs = useJson(query({ runs: "1" }), revision);
  const session = useJson(
    sessionId ? query({ session: sessionId }) : null,
    useMemo(() => [revision, sessionRevision], [revision, sessionRevision]),
  );

  const model = useMemo(
    () =>
      buildResearchModel(
        documents.data?.notes ?? [],
        documents.data?.edges ?? [],
        runs.data?.executions ?? [],
        new Set(session.data?.executions.map((e) => e.run)),
        filter === "run" || facet === "run",
      ),
    [documents.data, runs.data, session.data, filter, facet],
  );

  const nodes = model.nodes;
  const live = nodes.filter((n) => n.kind === "run" && !TERMINAL.has(n.status));
  const headlineRun = live.find((n) => n.mine) ?? live[0];

  useEffect(() => {
    if (!live.length) return;
    const timer = setInterval(() => {
      if (!document.hidden) refresh((n) => n + 1);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [live.length]);

  const matchesFacet = (n) => {
    if (facet === "all") return true;
    if (facet === "needs-you") {
      return (n.cls === "Decision" && (n.status ?? "open") === "open") || (n.cls === "Hypothesis" && n.verdict === "unsettled");
    }
    if (facet === "run") return n.kind === "run";
    return n.cls === facet;
  };

  const visible = nodes.filter((n) => (!filter || (n.cls ?? n.kind) === filter) && matchesFacet(n));
  const byId = new Map(visible.map((n) => [n.id, n]));
  const node = byId.get(selected);
  const references = useMemo(() => connections(nodes, model.links), [nodes, model.links]);
  const related = references.get(selected) ?? [];
  const { upstream, downstream } = useMemo(
    () => (node ? splitLineage(node.id, related) : { upstream: [], downstream: [] }),
    [node, related],
  );

  // Place the selected document between its upstream sources (rank 0, left) and downstream dependents (rank 2, right).
  const links = node ? related.map((r) => r.link) : model.links.filter((l) => byId.has(l.from) && byId.has(l.to));
  const neighbors = new Map(
    related.map(({ node: neighbor, link }) => [neighbor.id, { ...neighbor, rank: link.to === node.id ? 2 : 0 }]),
  );
  const displayed = node ? [{ ...node, rank: 1 }, ...neighbors.values()] : visible;

  const open = (id) => {
    if (!byId.has(id)) {
      setFilter("");
      setFacet("all");
    }
    const target = nodes.find((n) => n.id === id);
    highlightRun("");
    if (full && target?.kind === "run") {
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

  const close = () => {
    select("");
    highlightRun("");
  };

  const project = documents.data?.scope;
  const error = documents.error || runs.error || session.error;
  const run = node?.kind === "run";
  const showTriage = Boolean(full && !error && !node && model.nodes.length > 0);

  const screenButton = (
    <IconButton
      icon={full ? "minimize" : "maximize"}
      label={full ? "Back beside the chat" : "Full screen"}
      onClick={toggleScreen}
    />
  );

  const facetDefs = [
    ["all", "All", model.counts.all, null],
    ...(model.counts.needsYou > 0 ? [["needs-you", "Open Decisions", model.counts.needsYou, "needs-user"]] : []),
    ...(model.counts.hypotheses > 0 ? [["Hypothesis", "Hypotheses", model.counts.hypotheses, "merged"]] : []),
    ...(model.counts.milestones > 0 ? [["Milestone", "Milestones", model.counts.milestones, "working"]] : []),
    ...(model.counts.findings > 0 ? [["Finding", "Findings", model.counts.findings, "merged"]] : []),
    ...(model.counts.runs > 0 || (runs.data?.executions.length ?? 0) > 0
      ? [["run", "Molab Runs", Math.max(model.counts.runs, runs.data?.executions.length ? 1 : 0), "working"]]
      : []),
  ];

  const filterIds = useMemo(() => {
    if (!filter && facet === "all") return null;
    return new Set(visible.map((n) => n.id));
  }, [filter, facet, visible]);

  return (
    <Pane full={full} close={(node || highlight) && close}>
      <style>{missionCss + "\n" + researchCss}</style>

      {/* Single 44px Liquid Glass Toolbar — aligned with Autodev & Superagent */}
      <ContextBar
        name={error ? undefined : project}
        meta={!error && `${model.counts.docs} docs · ${model.counts.runs} ${model.counts.runs === 1 ? "run" : "runs"}`}
        status={
          !error &&
          headlineRun && (
            <button className="tv-clip" onClick={() => open(headlineRun.id)}>
              <Pill status={headlineRun.status}>
                {headlineRun.name} {headlineRun.status}
              </Pill>
            </button>
          )
        }
      >
        {!error && model.nodes.length > 0 && <Tabs label="Research view" tabs={VIEWS} value={view} onChange={setView} />}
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
            {[...new Set([...nodes.map((n) => n.cls ?? n.kind), ...(runs.data?.executions.length ? ["run"] : [])])].sort().map(
              (cls) => (
                <option key={cls}>{cls}</option>
              ),
            )}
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
        {!error && view === "Graph" && (
          <div className="rs-graph-stage">
            {full && model.nodes.length > 0 && (
              <div className="rs-graph-head">
                <MissionHeader
                  headline={node ? `Focused Lineage · ${node.name}` : model.headline}
                  activeFilter={node && `${upstream.length} upstream → ${downstream.length} downstream`}
                  onClearFilter={close}
                  facets={node ? undefined : facetDefs}
                  activeFacet={facet}
                  onFacet={(next) => {
                    close();
                    setFacet(next);
                  }}
                />
              </div>
            )}
            <div className="rs-graph-canvas">
              <CanvasRegion chat={chat} chatOverlay={Boolean(chat)}>
                {visible.length ? (
                  <Canvas
                    horizontal
                    showLegend={false}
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
                      if (nodes.find((n) => n.id === id)?.kind === "run") highlightRun(id);
                      else open(id);
                    }}
                    open={open}
                    full={full}
                  />
                ) : (
                  <EmptyState>
                    {!documents.data
                      ? "Loading…"
                      : filter || facet !== "all"
                        ? "No matching documents or runs."
                        : "No knowledge documents or runs in this project."}
                  </EmptyState>
                )}
              </CanvasRegion>
            </div>
          </div>
        )}

        {!error && view === "Index" && (
          <CanvasRegion chat={chat} chatOverlay={Boolean(chat)}>
            {model.nodes.length > 0 ? (
              <MissionShell
                stage={
                  <>
                    <MissionHeader
                      headline={`${project ? `${project} Study Index` : "Study Index"} · ${model.counts.docs} documents · ${model.counts.runs} Molab ${model.counts.runs === 1 ? "run" : "runs"}`}
                      facets={facetDefs}
                      activeFacet={facet}
                      onFacet={(next) => {
                        close();
                        setFacet(next);
                      }}
                    />
                    <MetricStrip items={model.metrics} />
                    <StreamTable
                      items={model.indexItems}
                      columns={["Document / Run", "Class", "Status / Verdict", "Links", "Updated"]}
                      searchLabel="Filter documents and runs"
                      searchPlaceholder="Search title, class, verdict, or run…"
                      filterIds={filterIds}
                      matchesQuery={(item, q) =>
                        item.node.name.toLowerCase().includes(q) ||
                        (item.node.detail ?? "").toLowerCase().includes(q) ||
                        item.kindLabel.toLowerCase().includes(q) ||
                        String(item.statusLabel ?? "").toLowerCase().includes(q)
                      }
                      onSelect={(id) => open(id)}
                      renderRow={(item) => (
                        <>
                          <td style={{ maxWidth: 320 }}>
                            <div className="tv-row" style={{ gap: 6 }}>
                              <TypeIcon type={item.node.kind === "run" ? "Run" : item.node.cls} />
                              <span className={`tv-strong tv-clip${item.node.kind === "run" ? " tv-mono" : ""}`}>
                                {item.node.name}
                              </span>
                            </div>
                            <div className="tv-meta tv-clip">{item.node.detail}</div>
                          </td>
                          <td className="tv-meta">{item.kindLabel}</td>
                          <td>
                            <Pill status={item.statusLabel} />
                          </td>
                          <td className="tv-mono tv-meta">
                            {item.links} {item.links === 1 ? "link" : "links"}
                          </td>
                          <td className="tv-mono tv-meta">{item.updated || "—"}</td>
                        </>
                      )}
                    />
                  </>
                }
                rail={null}
              />
            ) : (
              <EmptyState>
                {!documents.data ? "Loading…" : "No knowledge documents or runs in this project."}
              </EmptyState>
            )}
          </CanvasRegion>
        )}

        {showTriage && (
          <div className="rs-triage-slot">
            <ResearchTriage
              model={model}
              onOpenDoc={(id) => select(id)}
              onOpenRunSide={(runNode) => select(runNode.id)}
              onOpenRunTab={(runNode) => openRun(tabActions, runPage(runNode))}
              onQuote={quoteInChat}
            />
          </div>
        )}

        {!error && run && (
          <RunFrame
            page={runPage(node)}
            close={close}
            expand={(frame, search) => {
              if (!full) toggleScreen({ currentTarget: frame });
              openRun(tabActions, runPage(node), search);
              close();
            }}
          />
        )}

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
            {upstream.length > 0 && (
              <Section label={`Cites · Upstream (${upstream.length})`}>
                {upstream.map(({ node: target, role }) => (
                  <LinkRow
                    key={target.id + role}
                    name={target.name}
                    label={role}
                    icon={target.kind === "run" ? "Run" : target.cls}
                    onClick={() => open(target.id)}
                  />
                ))}
              </Section>
            )}
            {downstream.length > 0 && (
              <Section label={`Informs · Downstream (${downstream.length})`}>
                {downstream.map(({ node: target, role }) => (
                  <LinkRow
                    key={target.id + role}
                    name={target.name}
                    label={role}
                    icon={target.kind === "run" ? "Run" : target.cls}
                    onClick={() => open(target.id)}
                  />
                ))}
              </Section>
            )}
            {upstream.length === 0 && downstream.length === 0 && (
              <Section label="Linked">
                <span className="tv-meta">No links yet.</span>
              </Section>
            )}
          </Document>
        )}
      </div>
    </Pane>
  );
}
