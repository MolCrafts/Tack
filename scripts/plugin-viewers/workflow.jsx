// Recorded workflows, knowledge and assets. Bundled by build.mjs.
import {
  Pane,
  Band,
  ContextBar,
  Picker,
  Inspector,
  Section,
  Table,
  IconButton,
  EmptyState,
  ErrorBar,
  Tabs,
  Pill,
  relationLabel,
} from "./parts.jsx";
import { Canvas, CanvasRegion } from "./canvas.jsx";
import { parallelState, state, taskState } from "./state.ts";
import { citations, workflowGraph } from "./graph.ts";
import { duration } from "./format.ts";
import { plainText } from "./markdown.js";

/** @returns {{ nodes: any[], links: any[], loops?: any[] }} */
function graph(view, journal, job) {
  const docs = journal?.docs ?? [];
  const records = job
    ? [job]
    : view === "Assets"
      ? (journal?.assets ?? []).map((a) => ({
          id: a.id,
          name: a.title,
          kind: "Asset",
          detail: [a.id, a.execution, a.task].filter(Boolean).join(" · "),
        }))
      : view === "Knowledge"
        ? docs.map((d) => ({
            id: d.file,
            name: d.file,
            kind: "doc",
            cls: d.cls || "Note",
            body: d.body,
            detail: plainText(d.body),
          }))
        : (journal?.task_configs ?? []).map((t) => ({
            id: t.task_id,
            name: t.task_id,
            kind: "Task",
            status: t.status,
            detail: t.error?.message || t.reason || t.task_type,
            task: t,
          }));
  const ids = new Set(records.map((r) => r.id));
  const links = (
    view === "Knowledge"
      ? docs.flatMap((d) => d.links.map((l) => ({ from: d.file, to: l.target, role: relationLabel(l.role) })))
      : view === "Assets"
        ? []
        : (journal?.links ?? []).map((l) => ({ from: l.from, to: l.to, role: l.kind }))
  ).filter((e) => ids.has(e.from) && ids.has(e.to));
  if (view === "Knowledge") return citations(records, links);
  if (view === "Assets") return { nodes: records.map((r, order) => ({ ...r, order, rank: 0 })), links };
  const loops = view === "Workflow" ? (journal?.loops ?? []) : [];
  const graph = workflowGraph(records, links, loops, journal?.parallels ?? []);
  return {
    ...graph,
    loops,
    nodes: graph.nodes.map((/** @type {any} */ n) => {
      const iterations = loops.find((l) => l.until === n.id)?.iterations;
      const count = iterations?.filter((i) => i.route === "continue").length;
      const progress = n.parallel
        ? parallelState(n.parallel)
        : count && iterations.at(-1).route !== "exit"
          ? state(null, "no ×" + count)
          : taskState(n.status);
      return { ...n, progress };
    }),
  };
}
// Keep nested fields readable without nesting tables inside a narrow inspector.
function journalRows(record, prefix = "") {
  return Object.entries(record).flatMap(([key, value]) => {
    if (!prefix && ["task_id", "task_type", "status"].includes(key)) return [];
    const label = prefix + key;
    if (value !== null && typeof value === "object") {
      if (Object.keys(value).length) return journalRows(value, label + ".");
      return [[label, JSON.stringify(value)]];
    }
    return [[label, String(value)]];
  });
}
export function Workflow({
  full,
  back,
  chat,
  label,
  items,
  current,
  choose,
  refresh,
  error,
  empty,
  status,
  meta,
  journal,
  job,
  tabs,
  children,
}) {
  const [view, change] = React.useState("Workflow"),
    [focus, show] = React.useState(null);
  const close = () => show(null);
  const { nodes, links, loops = [] } = graph(view, journal, job);
  const loop = loops.find((l) => "loop:" + l.until === focus);
  const selected = nodes.find((n) => n.id === focus);
  const task = selected?.task;
  const fields = task ? journalRows(task) : [];
  return (
    <Pane full={full} close={focus && close}>
      <ContextBar
        back={back}
        picker={current && <Picker mono label={label} items={items} value={current.id} select={choose} />}
        meta={meta}
        status={status && <Pill status={status} />}
      >
        {current && <IconButton icon="panel-right" label="Details" onClick={() => show(true)} />}
        <IconButton icon="refresh" label="Refresh" onClick={refresh} />
      </ContextBar>
      {error && <ErrorBar message={error} />}
      {current && tabs && (
        <Band>
          <Tabs
            tabs={tabs}
            value={view}
            onChange={(v) => {
              change(v);
              close();
            }}
          />
          <span className="tv-meta tv-clip">
            {nodes.length} {view.toLowerCase()} entries · {links.length} links
          </span>
        </Band>
      )}
      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {nodes.length ? (
            <Canvas
              loops={loops}
              flow={view === "Workflow"}
              key={view}
              nodes={nodes}
              links={links}
              selected={focus}
              open={show}
              full={full}
            />
          ) : (
            !error && (
              <EmptyState>
                {view === "Knowledge"
                  ? "No knowledge documents recorded for this run."
                  : view === "Assets"
                    ? "No package assets recorded for this run."
                    : empty}
              </EmptyState>
            )
          )}
        </CanvasRegion>
        {focus && (
          <Inspector
            label={loop ? "Loop" : (selected?.cls ?? selected?.kind ?? label)}

            status={selected ? selected.status : status}
            title={loop ? "Repeat until " + loop.until : (selected?.name ?? current.label)}
            mono
            close={close}
            meta={task?.task_type ?? meta}
          >
            {selected && !task && !job && <Section>{selected.body ?? selected.detail}</Section>}
            {fields.length > 0 && (
              <Section label="Journal record">
                <Table columns={["Field", "Value"]} rows={fields} />
              </Section>
            )}
            {loop ? (
              <Section label="Iterations">
                <Table
                  columns={["#", "Status", "Route", "Duration", "Tasks"]}
                  rows={loop.iterations.map((i) => [
                    i.index,
                    <Pill status={i.status} />,
                    i.route,
                    i.started_at && (i.finished_at || i.status === "running")
                      ? duration(i.started_at, i.finished_at ?? Date.now())
                      : null,
                    Object.entries(i.tasks).map(([id, status]) => (
                      <div key={id}>
                        {id} <Pill status={status} />
                      </div>
                    )),
                  ])}
                />
              </Section>
            ) : (
              (!selected || task || job) && children
            )}
          </Inspector>
        )}
      </div>
    </Pane>
  );
}
