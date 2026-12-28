import { runState } from "../../../scripts/plugin-viewers/state.ts";
import {
  Band,
  ContextBar,
  ContextMenu,
  EmptyState,
  ErrorBar,
  Field,
  Icon,
  IconButton,
  Inspector,
  Log,
  Pane,
  Picker,
  Pill,
  Section,
  Select,
  Step,
  Table,
  Tabs,
  TextArea,
  Trail,
} from "../../../scripts/plugin-viewers/parts.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration, query } from "../../../scripts/plugin-viewers/format.ts";
import { board, buildAutodevModel } from "./model.ts";
import { PaceDetail } from "./pace.jsx";
import { Series } from "./series.jsx";
import {
  AutodevFlow,
  AutodevMatrix,
  AutodevRiver,
  AutodevStream,
  AutodevTriageRail,
} from "./swarm.jsx";
import { MissionHeader, MissionShell, missionCss } from "../../../scripts/plugin-viewers/mission.jsx";
import { isAutodevHandoff } from "../../../scripts/plugin-viewers/superagent-task.ts";
import swarmCss from "./swarm.css";

const endpoint = "api/tack/autodev";
const VIEWS = ["Flow", "Matrix", "Stream"];

function Start({ data, sessionId, close, select, refresh }) {
  const workflow = data.autodev;
  const { act, busy, error, fail } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try {
      const raw = String(form.get("args") || "").trim();
      const args = raw ? JSON.parse(raw) : {};
      const goal = String(form.get("goal") || "").trim();
      if (goal) args.goal = goal;
      const strategy = form.get("strategy");
      if (strategy) args.pipeline = String(strategy).split(",");
      const agents = String(form.get("agents") || "").trim();
      if (agents) args.agents = Number(agents);
      const gpus = String(form.get("gpus") || "").trim();
      if (gpus) args.compute = { ...args.compute, gpu_budget: Number(gpus) };
      act({ action: "run", session: sessionId, provider: form.get("provider"), args }, (result) => {
        select(result.runId);
        close();
      });
    } catch (err) {
      fail(err instanceof Error ? `Invalid JSON in advanced args: ${err.message}` : String(err));
    }
  }
  return (
    <Inspector title="Start an Autodev Run" label="Autodev" meta={workflow.name} close={close}>
      <Section>
        {workflow.description}
        {workflow.whenToUse && <p>{workflow.whenToUse}</p>}
        {workflow.problem ? (
          <ErrorBar message={workflow.problem} />
        ) : (
          <form className="tv-form" onSubmit={submit}>
            <label>
              Goal
              <Field name="goal" placeholder="e.g. Parity with PySCF on CPU and CUDA" />
            </label>
            <label>
              Pipeline
              <Select name="strategy" defaultValue="">
                <option value="">Classic Autodev loop (census → land)</option>
                <option value="opt">Optimize existing code</option>
                <option value="dev">Develop a capability</option>
                <option value="dev,opt">Develop, verify, then optimize</option>
              </Select>
            </label>
            <div className="ad-form-row">
              <label>
                Max agents
                <Field name="agents" type="number" min="1" step="1" placeholder="16" />
              </label>
              <label>
                GPUs in use at the same time
                <Field name="gpus" type="number" min="0" step="1" placeholder="4" />
              </label>
            </div>
            <label>
              Worker provider
              <Select name="provider" defaultValue={data.provider}>
                {[...new Set([data.provider, ...data.providers])].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
            </label>
            <details className="ad-adv-details">
              <summary>Advanced JSON args (optional)</summary>
              <label>
                Args (JSON object)
                <TextArea name="args" defaultValue="{}" spellCheck={false} />
              </label>
            </details>
            {error && <ErrorBar message={error} />}
            <button type="submit" className="tv-primary" disabled={busy || !sessionId}>
              Start Run
            </button>
            {!sessionId && <span className="tv-meta">Open a conversation first.</span>}
          </form>
        )}
      </Section>
      {workflow.phases && <Section label="Phases">{workflow.phases.join(" · ")}</Section>}
    </Inspector>
  );
}

function Calls({ agents }) {
  return (
    <Section label="Agent calls">
      <Table
        columns={["Call", "Agent", "Phase", "Duration"]}
        rows={agents.map((a) => [
          "#" + a.seq,
          <span className="tv-row">
            <Step status={a.outcome} />
            {a.label}
          </span>,
          a.phase,
          duration(a.startedAt, a.endedAt),
        ])}
      />
    </Section>
  );
}

function Run({ run, phase, close, pick }) {
  const calls = phase ? run.agents.filter((a) => a.phase === phase.phase) : run.agents;
  return (
    <Inspector
      label={phase ? "Phase" : "Run Logs"}
      title={phase?.phase ?? run.id}
      status={phase?.status ?? run.status}
      mono={!phase}
      close={close}
      meta={
        phase
          ? [
              !phase.wave && "Once per run",
              phase.current + " of " + phase.total + " " + phase.unit,
              phase.startedAt && duration(phase.startedAt, phase.endedAt),
            ]
              .filter(Boolean)
              .join(" · ")
          : [run.name, run.saved?.provider, run.saved?.path, run.saved?.jobId].filter(Boolean).join(" · ")
      }
    >
      <Section>{phase ? run.phases.find((p) => p.title === phase.phase)?.detail : run.description}</Section>
      {phase && (
        <Section label="Phases">
          {run.progress.phases.map((p) => (
            <button key={p.phase} type="button" className="tv-line" data-current={p === phase} onClick={() => pick(p.phase)}>
              <Step status={p.status} />
              {p.phase}
            </button>
          ))}
        </Section>
      )}
      <Calls agents={calls} />
      {!phase && (
        <Section label="Narration">
          <Log live={run.status === "running"}>{run.lines.map((l) => l.text).join("\n") || "Nothing logged yet."}</Log>
        </Section>
      )}
      {run.value !== undefined && (
        <Section label="Return value">
          <Log>{JSON.stringify(run.value, null, 2)}</Log>
        </Section>
      )}
    </Inspector>
  );
}

export default function Autodev({ sessionId, revision, full, chat, back, inputActions }) {
  const [chosen, select] = React.useState("");
  const [focus, show] = React.useState("");
  const [view, setView] = React.useState("Flow");
  const [facet, setFacet] = React.useState("all");
  const [areaFilter, setAreaFilter] = React.useState("all");
  const [activeValveId, setActiveValveId] = React.useState("");
  const [selectedSlug, setSelectedSlug] = React.useState("");
  const [stopAnchor, setStopAnchor] = React.useState(null);

  const list = useJson(query(endpoint, !back && sessionId ? { session: sessionId } : null), revision, 3000);
  const runs = list.data?.runs ?? [];
  const current = runs.find((r) => r.id === chosen) ?? runs.find((r) => r.status === "running") ?? runs[0];
  // A run that ended does not change any more.
  const detail = useJson(
    current && query(endpoint, { run: current.id }),
    current?.status,
    current?.status === "running" ? 3000 : 0,
  );
  // Silently observe Superagent when enabled so Autodev composes live PR/Review status without duplicating logic.
  const superagent = useJson("api/superagent", revision, current?.status === "running" ? 6000 : 0);
  const superagentTasks = superagent.data?.tasks ?? [];
  const superagentHandoffs = React.useMemo(
    () => superagentTasks.filter((t) => isAutodevHandoff(t) && t.stage !== "done" && t.stage !== "cancelled").length,
    [superagentTasks],
  );
  const run = detail.data?.run;
  const { act, error, busy } = useAction(endpoint, () => {
    list.refresh();
    detail.refresh();
  });

  const series = run?.saved?.args?.pipeline !== undefined;
  const progress = run?.progress;
  const phases = progress?.phases ?? [];
  const at = Math.max(
    0,
    phases.findIndex((p) => p.phase === run?.phase || p.status === "running"),
  );
  const { items: rows } = React.useMemo(
    () => (progress && run ? board(progress, run.agents) : { items: [], tallies: [] }),
    [progress, run],
  );
  const model = React.useMemo(
    () => (run && progress && !series ? buildAutodevModel(run, rows) : null),
    [run, progress, series, rows],
  );

  // Compute active filter set (combining Area, State facet, and Bottleneck Valve cross-filter)
  const activeValve = model?.valves.find((v) => v.id === activeValveId) ?? null;
  const filterSlugs = React.useMemo(() => {
    if (!model) return null;
    if (facet === "all" && areaFilter === "all" && !activeValve) return null;
    const set = new Set();
    for (const item of model.items) {
      if (areaFilter !== "all" && item.areaId !== areaFilter) continue;
      if (facet !== "all" && item.tone !== facet) continue;
      if (activeValve && !activeValve.slugs.has(item.slug)) continue;
      set.add(item.slug);
    }
    return set;
  }, [model, facet, areaFilter, activeValve]);

  const selectedItem = model?.items.find((i) => i.slug === selectedSlug) ?? null;
  const phase = phases.find((p) => p.phase === focus);
  const closeOverlay = () => {
    if (stopAnchor) setStopAnchor(null);
    else if (focus) show("");
    else if (selectedSlug) setSelectedSlug("");
  };
  const failure = list.error || detail.error || error || run?.error;
  const live = run?.status === "running";

  const pulseMeta = run
    ? [
        run.pace ? `${run.pace.agents.now}/${run.pace.agents.places} agents` : null,
        run.pace ? `${run.pace.merged.perHour}/hr` : null,
        duration(run.startedAt, run.endedAt),
        run.saved?.provider,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";

  const handleAnswer = (slug, text, done) => {
    if (!run) return;
    act({ action: "answer", run: run.id, item: slug, text }, done);
  };

  return (
    <Pane full={full} close={(stopAnchor || focus || selectedSlug) && closeOverlay}>
      <style>{missionCss + "\n" + swarmCss}</style>

      {/* Single 44px Liquid Glass Toolbar */}
      <ContextBar
        back={back}
        picker={
          current && (
            <Picker
              mono
              label="Run"
              items={runs}
              value={current.id}
              select={(id) => {
                select(id);
                show("");
                setSelectedSlug("");
                setActiveValveId("");
                setFacet("all");
                setAreaFilter("all");
              }}
            />
          )
        }
        status={run && <Pill status={run.status} />}
        meta={pulseMeta && <span className="mc-head-pulse">{pulseMeta}</span>}
      >
        {model && model.items.length > 0 && <Tabs label="Autodev view" tabs={VIEWS} value={view} onChange={setView} />}
        {run && <IconButton icon="terminal" label="Run Logs" onClick={() => show("logs")} />}
        {run?.cancellable && live && (
          <button
            type="button"
            className="mc-toolbar-btn"
            data-tone="danger"
            aria-label="Stop run…"
            title="Stop run…"
            aria-haspopup="menu"
            aria-expanded={Boolean(stopAnchor)}
            disabled={busy}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setStopAnchor({ label: "Stop run options", trigger: e.currentTarget, x: rect.left, y: rect.bottom + 6 });
            }}
          >
            <Icon name="stop" size={12} />
            <span className="mc-btn-label">Stop…</span>
          </button>
        )}
        {run?.resumable && (
          <IconButton
            icon="play"
            label="Resume Run"
            disabled={busy}
            onClick={() => act({ action: "resume", run: run.id })}
          />
        )}
        {current && list.data?.autodev && (
          <button
            type="button"
            className="mc-toolbar-btn"
            data-tone="accent"
            aria-label="Start Run…"
            title="Start Run…"
            onClick={() => show("start")}
          >
            <Icon name="plus" size={13} />
            <span className="mc-btn-label">Start Run…</span>
          </button>
        )}
      </ContextBar>

      {/* Stop Confirmation Popover (End After Steps vs Cancel Immediately) */}
      {stopAnchor && run && (
        <ContextMenu
          anchor={stopAnchor}
          close={() => setStopAnchor(null)}
          items={[
            ...(!series
              ? [
                  {
                    label: "End After Current Steps",
                    icon: "clock",
                    action: () => act({ action: "end", run: run.id }),
                  },
                ]
              : []),
            {
              label: "Cancel Immediately",
              icon: "stop",
              role: "destructive",
              action: () => act({ action: "cancel", run: run.id }),
            },
          ]}
        />
      )}

      {/* Keep compact phase Band only for linear Pipeline (Series) runs */}
      {series && phases.length > 0 && (
        <Band progress={runState(run.status, phases)}>
          <Trail steps={phases.map((p) => p.status)} names={phases.map((p) => p.phase)} onPick={(i) => show(phases[i].phase)} />
          <div>
            <div className="tv-strong tv-clip">{phases[at].phase}</div>
            <div className="tv-meta tv-clip">
              phase {at + 1} of {phases.length}
            </div>
          </div>
        </Band>
      )}

      {failure && <ErrorBar message={failure} />}

      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {series ? (
            <Series run={run} pick={show} />
          ) : model && model.items.length > 0 ? (
            <MissionShell
              stage={
                <>
                  <MissionHeader
                    headline={model.headline}
                    activeFilter={activeValve && `Filter: ${activeValve.title} (${activeValve.value})`}
                    onClearFilter={() => setActiveValveId("")}
                    extraRight={
                      model.areas.length > 1 && (
                        <label className="mc-select-pill">
                          <select
                            aria-label="Filter by area"
                            value={areaFilter}
                            onChange={(e) => setAreaFilter(e.target.value)}
                          >
                            <option value="all">
                              All {model.areas.length} Areas ({model.counts.all})
                            </option>
                            {model.areas.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.name} ({a.items.length})
                              </option>
                            ))}
                          </select>
                          <Icon name="chevron-down" size={12} />
                        </label>
                      )
                    }
                    facets={[
                      ["all", "All items", model.counts.all, null],
                      ["working", "Working", model.counts.working, "working"],
                      ["waiting", "Waiting", model.counts.waiting, "waiting"],
                      ...(model.counts.needsUser > 0 ? [["needs-user", "Needs you", model.counts.needsUser, "needs-user"]] : []),
                      ...(model.counts.blocked > 0 ? [["blocked", "Blocked", model.counts.blocked, "blocked"]] : []),
                      ["landed", "Landed", model.counts.landed, "landed"],
                    ]}
                    activeFacet={facet}
                    onFacet={setFacet}
                  />

                  {view === "Flow" && (
                    <>
                      <AutodevFlow
                        model={model}
                        filterIds={filterSlugs}
                        selectedSlug={selectedSlug}
                        onSelect={setSelectedSlug}
                        superagentHandoffCount={superagentHandoffs}
                      />
                      {run?.pace && (
                        <AutodevRiver pace={run.pace} live={live} openDetail={() => show("pace")} />
                      )}
                    </>
                  )}

                  {view === "Matrix" && (
                    <AutodevMatrix
                      areas={areaFilter === "all" ? model.areas : model.areas.filter((a) => a.id === areaFilter)}
                      stages={model.stages}
                      backends={model.backends}
                      filterIds={filterSlugs}
                      onSelect={setSelectedSlug}
                    />
                  )}

                  {view === "Stream" && (
                    <AutodevStream items={model.items} filterIds={filterSlugs} onSelect={setSelectedSlug} />
                  )}
                </>
              }
              rail={
                <AutodevTriageRail
                  model={model}
                  live={live}
                  activeValveId={activeValveId}
                  onToggleValve={(id) => setActiveValveId((cur) => (cur === id ? "" : id))}
                  selectedItem={selectedItem}
                  onSelect={setSelectedSlug}
                  onClearSelect={() => setSelectedSlug("")}
                  onAnswer={handleAnswer}
                  busy={busy}
                  inputActions={inputActions}
                  onOpenPace={() => show("pace")}
                  superagentTasks={superagentTasks}
                  onRefreshSuperagent={superagent.refresh}
                />
              }
            />
          ) : (
            !failure && (
              <EmptyState>
                {!list.data || (current && !run)
                  ? "Loading…"
                  : current
                    ? "No items reported yet."
                    : "No Autodev run in this session yet."}
                {!current && list.data?.autodev && (
                  <button type="button" className="tv-primary" onClick={() => show("start")}>
                    Start Run…
                  </button>
                )}
              </EmptyState>
            )
          )}
        </CanvasRegion>

        {focus === "start" && list.data && (
          <Start data={list.data} sessionId={sessionId} close={() => show("")} select={select} refresh={list.refresh} />
        )}
        {(focus === "logs" || phase) && run && <Run run={run} phase={phase} close={() => show("")} pick={show} />}
        {focus === "pace" && run?.pace && (
          <PaceDetail
            pace={run.pace}
            live={live}
            close={() => show("")}
            onPickSlug={(slug) => {
              setSelectedSlug(slug);
              show("");
            }}
          />
        )}
      </div>
    </Pane>
  );
}
