import { runState } from "../../../scripts/plugin-viewers/state.ts";
import {
  Band,
  ContextBar,
  ContextMenu,
  EmptyState,
  ErrorBar,
  Field,
  IconButton,
  Pane,
  Picker,
  Pill,
  Section,
  Select,
  TextArea,
  Trail,
} from "../../../scripts/plugin-viewers/parts.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useSize } from "../../../scripts/plugin-viewers/mission.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration, query } from "../../../scripts/plugin-viewers/format.ts";
import { badgeOf, board, buildSpurModel } from "./model.ts";
import { Charts } from "./charts.jsx";
import { Series } from "./series.jsx";
import { AreaDetail, ChatReference, ItemDetail, ItemList, Logs, Reports, Sheet } from "./sheet.jsx";
import { LastReport, LiveBar, Telemetry, TrunkRed } from "./strip.jsx";
import { Swarm } from "./swarm.jsx";
import chartsCss from "./charts.css";
import swarmCss from "./swarm.css";

const endpoint = "api/tack/spur";
/** Below this width, in rem, there is no room beside the page and the inspector covers it (swarm.css has the same number). */
const COVERED = 56;
const logsMeta = (run) => [run.name, run.id, run.saved?.provider, run.saved?.jobId].filter(Boolean).join(" · ");

function Start({ data, sessionId, close, select, refresh }) {
  const workflow = data.spur;
  const { act, busy, error, fail } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try {
      const raw = String(form.get("args") || "").trim();
      const parsed = raw ? JSON.parse(raw) : {};
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return fail("Advanced args must be a JSON object.");
      }
      const args = parsed;
      const goal = String(form.get("goal") || "").trim();
      if (goal) args.goal = goal;
      const strategy = form.get("strategy");
      if (strategy) args.pipeline = String(strategy).split(",");
      const agents = String(form.get("agents") || "").trim();
      if (agents) args.agents = Number(agents);
      const gpus = String(form.get("gpus") || "").trim();
      if (gpus) {
        if (args.compute !== undefined && (typeof args.compute !== "object" || args.compute === null || Array.isArray(args.compute))) {
          return fail("Advanced args.compute must be a JSON object.");
        }
        args.compute = { ...args.compute, gpu_budget: Number(gpus) };
      }
      act({ action: "run", session: sessionId, provider: form.get("provider"), args }, (result) => {
        select(result.runId);
        close();
      });
    } catch (err) {
      fail(err instanceof Error ? `Invalid JSON in advanced args: ${err.message}` : String(err));
    }
  }
  return (
    <Sheet title="Start Run" meta={workflow.name} close={close}>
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
                <option value="">Classic Spur loop (census → land)</option>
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
    </Sheet>
  );
}

/** What each way of stopping does (../src/runs.ts). */
const stopChoices = ({ series, ending, stopPolicy, stop }) => [
  ...(series || ending || stopPolicy === "after_steps"
    ? []
    : [
        { label: "End After Current Steps", detail: "Agents finish what they are doing. Nothing new starts.", action: () => stop("stop", "after_steps") },
        ...(stopPolicy === "after_items"
          ? []
          : [{ label: "Finish Active Items", detail: "Finish items already in progress through merge; keep queued items for resume.", action: () => stop("stop", "after_items") }]),
        ...(stopPolicy === "after_queue"
          ? []
          : [{ label: "Drain Queue", detail: "Finish all queued items through merge, skip new discovery waves.", action: () => stop("stop", "after_queue") }]),
      ]),
  {
    label: "Cancel Now",
    detail: series
      ? "Agents stop at once. A pipeline cannot be resumed."
      : "Agents stop at once, and a step under way may have to be done again. Merged items stay, and you can resume.",
    role: "destructive",
    action: () => stop("cancel"),
  },
];

/** The focus goes to the inspector when it opens, and back to what opened it when it closes. */
function useOpener(root, open) {
  const opener = React.useRef({ element: null, stage: "" });
  const was = React.useRef(open);
  React.useLayoutEffect(() => {
    if (was.current === open) return;
    was.current = open;
    if (open) return;
    const { element, stage } = opener.current;
    const back = element?.isConnected && element !== document.body ? element : root.current.querySelector(`[data-stage="${stage}"], .ad-facets button`);
    back?.focus({ preventScroll: true });
  }, [open]);
  return (stage = "") => {
    if (!was.current) opener.current = { element: document.activeElement, stage };
  };
}

function PipelinePhases({ run, phases, onPick }) {
  const at = Math.max(0, phases.findIndex((phase) => phase.phase === run.phase || phase.status === "running"));
  return (
    <Band progress={runState(run.status, phases)}>
      <Trail steps={phases.map((phase) => phase.status)} names={phases.map((phase) => phase.phase)} onPick={(i) => onPick(phases[i].phase)} />
      <div>
        <div className="tv-strong tv-clip">{phases[at].phase}</div>
        <div className="tv-meta tv-clip">
          phase {at + 1} of {phases.length}
        </div>
      </div>
    </Band>
  );
}

export default function Spur({ sessionId, revision, full, chat, back, inputActions }) {
  const [chosen, select] = React.useState("");
  /** What the inspector shows: "logs", "start" or a phase of a pipeline; else the item, else the stage. */
  const [focus, show] = React.useState("");
  const [stage, setStage] = React.useState("");
  const [slug, setSlug] = React.useState("");
  const [areaId, setAreaId] = React.useState("");
  const [facet, setFacet] = React.useState("");
  const [stopAnchor, setStopAnchor] = React.useState(null);
  /** The run that was asked to end after its steps; it says so itself only when it has. */
  const [ending, setEnding] = React.useState("");
  const closeMenu = React.useCallback(() => setStopAnchor(null), []);
  const [body, { width }] = useSize();
  const resume = React.useRef(null);
  const stopping = React.useRef(false);

  const list = useJson(query(endpoint, !back && sessionId ? { session: sessionId } : null), revision, 3000);
  const runs = list.data?.runs ?? [];
  const current = runs.find((r) => r.id === chosen) ?? runs.find((r) => r.status === "running") ?? runs[0];
  // A run that ended does not change any more.
  const detail = useJson(
    current && query(endpoint, { run: current.id }),
    current?.status,
    current?.status === "running" ? 3000 : 0,
  );
  const run = detail.data?.run;
  const { act, error, busy } = useAction(endpoint, () => {
    list.refresh();
    detail.refresh();
  });

  const live = run?.status === "running";
  const series = run?.saved?.args?.pipeline !== undefined;
  const phases = run?.progress?.phases ?? [];
  const model = React.useMemo(
    () => (run?.progress && !series ? buildSpurModel(run, board(run.progress, run.agents).items) : null),
    [run, series],
  );
  const item = model?.items.find((one) => one.slug === slug);
  const phase = phases.find((one) => one.phase === focus);
  const items = model?.stages.find((one) => one.name === stage)?.items;
  const area = model?.areas.find((one) => one.id === areaId);
  const only = React.useMemo(() => area && new Set(area.items.map((one) => one.slug)), [area]);
  const reports = focus === "reports" && model?.reports.length > 0;
  const sheet = (focus === "start" && list.data) || ((focus === "logs" || phase) && run) || reports || item || items || area;
  const covered = Boolean(sheet) && width < COVERED * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const open = useOpener(body, Boolean(sheet));

  const openPanel = (name) => {
    open();
    show(name);
  };
  const openStage = (name) => {
    open(name);
    show("");
    setSlug("");
    setAreaId("");
    setStage(name);
  };
  const openArea = (id) => {
    if (id === areaId) return closeSheet();
    open();
    show("");
    setSlug("");
    setStage("");
    setAreaId(id);
  };
  /** `list`: the stage whose list it was chosen from. `at`: the stage its mark is in. */
  const openItem = (name, { list = "", at = list } = {}) => {
    open(at);
    show("");
    // From the swarm, not from the list of an area.
    if (at) setAreaId("");
    setStage(list);
    setSlug(name);
  };
  const closeSheet = () => {
    show("");
    setAreaId("");
    setSlug("");
    setStage("");
  };
  /** One step back: from the logs to what was open, from an item to the list it came from. */
  const stepBack = () => {
    if (stopAnchor) setStopAnchor(null);
    else if (focus) show("");
    else if (slug && (items || area)) setSlug("");
    else closeSheet();
  };
  const stop = (action, policy) => {
    stopAnchor.trigger.focus();
    stopping.current = true;
    act(policy ? { action, run: run.id, policy } : { action, run: run.id }, () => (action === "end" || policy === "after_steps") && setEnding(run.id));
  };
  // Stop goes away with the run it stopped; what stands in its place is Resume.
  React.useLayoutEffect(() => {
    if (live || !stopping.current) return;
    stopping.current = false;
    if (document.activeElement === document.body) resume.current?.querySelector("button")?.focus();
  }, [live]);

  const failure = list.error || detail.error || error || run?.error;
  const badge = run && (model ? badgeOf(run, model, ending === run.id) : null);
  return (
    <Pane full={full} close={(stopAnchor || sheet) && stepBack}>
      <style>{swarmCss + chartsCss}</style>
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
                closeSheet();
                setFacet("");
              }}
            />
          )
        }
        status={
          run && (
            <span className="ad-badge" data-live={live || undefined}>
              {badge ? <Pill color={badge.tone}>{badge.text}</Pill> : <Pill status={run.status} />}
            </span>
          )
        }
        meta={series && [duration(run.startedAt, run.endedAt), run.saved.provider].filter(Boolean).join(" · ")}
      >
        {run && <IconButton icon="terminal" label="Logs" onClick={() => openPanel("logs")} />}
        {run?.resumable && (
          <span ref={resume}>
            <IconButton icon="play" label="Resume Run" disabled={busy} onClick={() => act({ action: "resume", run: run.id })} />
          </span>
        )}
        {run?.cancellable && live && !series && (
          <IconButton
            icon={run.paused ? "play" : "pause"}
            label={run.paused ? "Resume Paused Run" : "Pause Run"}
            disabled={busy}
            onClick={() => act({ action: run.paused ? "unpause" : "pause", run: run.id })}
          />
        )}
        {run?.cancellable && live && (
          <IconButton
            className="tv-icon ad-stop"
            icon="stop"
            label="Stop…"
            aria-haspopup="menu"
            aria-expanded={Boolean(stopAnchor)}
            disabled={busy}
            onClick={(event) => {
              const { right, bottom } = event.currentTarget.getBoundingClientRect();
              setStopAnchor({ label: "Stop the run", trigger: event.currentTarget, x: right, y: bottom + 8 });
            }}
          />
        )}
        {current && list.data?.spur && <IconButton className="tv-icon ad-start" icon="plus" label="Start Run" onClick={() => openPanel("start")} />}
      </ContextBar>
      {stopAnchor && run && (
        <ContextMenu anchor={stopAnchor} close={closeMenu} items={stopChoices({ series, ending: ending === run.id, stopPolicy: run.stopPolicy, stop })} />
      )}

      {series && phases.length > 0 && <PipelinePhases run={run} phases={phases} onPick={openPanel} />}
      {failure && <ErrorBar message={failure} />}

      <div className="tv-body" ref={body}>
        <CanvasRegion chat={chat} inert={covered}>
          {series ? (
            <Series run={run} pick={openPanel} />
          ) : model?.items.length > 0 ? (
            <div className="ad-page">
              <div className="ad-screen">
                <Telemetry run={run} model={model} live={live} facet={facet} onFacet={setFacet} area={areaId} onArea={openArea} />
                <LastReport reports={model.reports} onOpen={() => openPanel("reports")} />
                {/* Read out when it changes, so it holds no number that changes by itself. */}
                <div className="ad-said" role="status">
                  {model.trunk.suite?.ok === false && `The complete suites failed on ${model.trunk.name}.`}
                </div>
                <div className="ad-said" role="status">
                  {run.paused
                    ? "The run is paused until resumed."
                    : ending === run.id || run.stopPolicy === "after_steps"
                      ? (live ? "The run ends after the current steps." : "The run has ended.")
                      : run.stopPolicy === "after_items"
                        ? (live ? "Finishing active items; queued items stay for resume." : "Stopped after active items.")
                        : run.stopPolicy === "after_queue"
                          ? (live ? "Draining queued items without new waves." : "Drained queued items.")
                          : ""}
                </div>
                <TrunkRed {...model.trunk} />
                <div className="ad-main">
                  <Swarm
                    scene={run.id}
                    stages={model.stages}
                    sentBack={model.sentBack}
                    live={live}
                    facet={facet}
                    only={only}
                    selected={slug}
                    onItem={(name, at) => openItem(name, { at })}
                    onStage={openStage}
                  />
                  <Charts run={run} live={live} />
                </div>
                <LiveBar latest={model.latest} live={live} provider={run.saved?.provider} total={model.items.length} />
              </div>
            </div>
          ) : (
            !failure && (
              <EmptyState>
                {!list.data || (current && !run)
                  ? "Loading…"
                  : current
                    ? "No items reported yet."
                    : "No Spur run in this session yet."}
                {!current && list.data?.spur && (
                  <button type="button" className="tv-primary" onClick={() => openPanel("start")}>
                    Start Run
                  </button>
                )}
              </EmptyState>
            )
          )}
        </CanvasRegion>

        {focus === "start" && list.data ? (
          <Start data={list.data} sessionId={sessionId} close={closeSheet} select={select} refresh={list.refresh} />
        ) : (focus === "logs" || phase) && run ? (
          <Sheet title={phase?.phase ?? "Logs"} meta={phase ? run.phases.find((one) => one.title === phase.phase)?.detail : logsMeta(run)} close={closeSheet}>
            <Logs run={run} phase={phase} onPhase={show} />
          </Sheet>
        ) : reports ? (
          <Sheet title="Reports" close={closeSheet}>
            <Reports reports={model.reports} />
          </Sheet>
        ) : item ? (
          <Sheet title={item.slug} mono back={(items && stage) || area?.name} onBack={stepBack} close={closeSheet} actions={<ChatReference slug={item.slug} inputActions={inputActions} />}>
            <ItemDetail item={item} live={live} />
          </Sheet>
        ) : area ? (
          <Sheet title={area.name} close={closeSheet}>
            <AreaDetail area={area} onItem={(name) => openItem(name)} />
          </Sheet>
        ) : (
          items && (
            <Sheet title={stage} close={closeSheet}>
              <ItemList name={stage} items={items} all={model.items} live={live} onItem={(name) => openItem(name, { list: stage })} />
            </Sheet>
          )
        )}
      </div>
    </Pane>
  );
}
