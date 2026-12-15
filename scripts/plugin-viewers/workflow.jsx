// Recorded workflows, knowledge and assets. Bundled by build.mjs.
import {
  Pane,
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
  family,
} from "./parts.jsx";
import { Canvas, CanvasRegion } from "./canvas.jsx";
import { backbone } from "./graph.ts";
import { plainText } from "./markdown.js";

function graph(view, journal, focus, all, job) {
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
      ? docs.flatMap((d) => d.links.map((l) => ({ from: d.file, to: l.target, role: l.role })))
      : view === "Assets"
        ? []
        : (journal?.links ?? []).map((l) => ({ from: l.from ?? l.source, to: l.to ?? l.target, role: l.kind ?? l.role }))
  ).filter((e) => ids.has(e.from) && ids.has(e.to));
  const tree = backbone(records, links);
  const ranks = new Map();
  for (const e of tree) ranks.set(e.to, (ranks.get(e.from) ?? 0) + 1);
  return {
    nodes: records.map((r, order) => ({ ...r, order, rank: ranks.get(r.id) ?? 0 })),
    links: links.filter((e) => all || tree.includes(e) || e.from === focus || e.to === focus),
    extra: links.length > tree.length,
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
    [focus, show] = React.useState(null),
    [all, expand] = React.useState(false);
  const close = () => show(null);
  const { nodes, links, extra } = graph(view, journal, focus, all, job);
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
        {extra && (
          <IconButton
            icon="filter"
            label={all ? "Hide links" : "Show links"}
            aria-pressed={all}
            onClick={() => expand(!all)}
          />
        )}
        {current && <IconButton icon="panel-right" label="Details" onClick={() => show(true)} />}
        <IconButton icon="refresh" label="Refresh" onClick={refresh} />
      </ContextBar>
      {error && <ErrorBar message={error} />}
      {current && tabs && (
        <div className="tv-band tv-row">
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
        </div>
      )}
      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {nodes.length ? (
            <Canvas key={view} nodes={nodes} links={links} selected={focus} open={show} full={full} />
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
            label={selected?.cls ?? selected?.kind ?? label}
            color={family(selected?.cls)}
            status={selected ? selected.status : status}
            title={selected?.name ?? current.label}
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
            {(!selected || task || job) && children}
          </Inspector>
        )}
      </div>
    </Pane>
  );
}
