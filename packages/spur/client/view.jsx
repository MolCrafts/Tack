import {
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
} from "../../../scripts/plugin-viewers/parts.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useSize } from "../../../scripts/plugin-viewers/mission.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { query } from "../../../scripts/plugin-viewers/format.ts";
import { withGpus } from "../src/gpus.ts";
import { AgentsGraph, resolveRoles, RoleDetail } from "./agents.jsx";
import { badgeOf, buildSpurModel } from "./model.ts";
import { Charts } from "./charts.jsx";
import { AreaDetail, ChatReference, ItemDetail, ItemList, Logs, MetricsDetail, Reports, Sheet } from "./sheet.jsx";
import { LiveBar, Telemetry, TrunkRed } from "./strip.jsx";
import { Swarm } from "./swarm.jsx";
import agentsCss from "./agents.css";
import chartsCss from "./charts.css";
import swarmCss from "./swarm.css";

const endpoint = "api/tack/spur";
/** Below this width, in rem, there is no room beside the page and the inspector covers it (swarm.css has the same number). */
const COVERED = 56;
const logsMeta = ({ name, id, saved }) => [name, id, saved.provider, saved.jobId].filter(Boolean).join(" · ");

function Start({ data, sessionId, close, select, refresh }) {
  const workflow = data.spur;
  const { act, busy, error, fail } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const field = (name) => String(form.get(name)).trim();
    const [goal, agents, gpus] = ["goal", "agents", "gpus"].map(field);
    let args;
    try {
      args = JSON.parse(field("args") || "{}");
    } catch (error) {
      return fail(`Invalid JSON in advanced args: ${error.message}`);
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) return fail("Advanced args must be a JSON object.");
    if (goal) args.goal = goal;
    if (agents) args.agents = Number(agents);
    if (gpus) args = withGpus(args, Number(gpus));
    act({ action: "run", session: sessionId, provider: form.get("provider"), args }, (result) => {
      select(result.runId);
      close();
    });
  }
  return (
    <Sheet title="Start Run" meta={workflow.name} close={close}>
      <Section>
        {workflow.description}
        <p>{workflow.whenToUse}</p>
        <form className="tv-form" onSubmit={submit}>
          <label>
            Goal
            <Field name="goal" placeholder="e.g. Parity with PySCF on CPU and CUDA" />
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
      </Section>
      <Section label="Phases">{workflow.phases.join(" · ")}</Section>
    </Sheet>
  );
}

/** What each way of stopping does (../src/runs.ts); the one the run was told already is left out. */
const stopChoices = (told, stop) => [
  ...[
    { policy: "after_steps", label: "End After Current Steps", detail: "Agents finish what they are doing. Nothing new starts." },
    { policy: "after_items", label: "Finish Active Items", detail: "Finish items already in progress through merge; keep queued items for resume." },
    { policy: "after_queue", label: "Drain Queue", detail: "Finish all queued items through merge, skip new discovery waves." },
  ]
    .filter(({ policy }) => told !== "after_steps" && told !== policy)
    .map(({ policy, ...choice }) => ({ ...choice, action: () => stop({ action: "stop", policy }) })),
  {
    label: "Cancel Now",
    detail: "Agents stop at once, and a step under way may have to be done again. Merged items stay, and you can resume.",
    role: "destructive",
    action: () => stop({ action: "cancel" }),
  },
];

/** Read out of a run that was told to stop: while it goes on, and when it has ended. */
const TOLD = {
  after_steps: ["The run ends after the current steps.", "The run has ended."],
  after_items: ["Finishing active items; queued items stay for resume.", "Stopped after active items."],
  after_queue: ["Draining queued items without new waves.", "Drained queued items."],
};

/** Nothing in the inspector. `focus`: "logs", "start", "reports", "metrics", or "role"; without it, the item, else the stage or the area. */
const CLOSED = { focus: "", stage: "", slug: "", areaId: "", roleId: "" };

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

export default function Spur({ sessionId, revision, full, chat, back, inputActions }) {
  const [chosen, select] = React.useState("");
  const [screen, setScreen] = React.useState("swarm");
  const [{ focus, stage, slug, areaId, roleId }, show] = React.useState(CLOSED);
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
  const model = React.useMemo(() => run && buildSpurModel(run), [run]);
  const roles = React.useMemo(() => resolveRoles(list.data?.roles), [list.data?.roles]);
  const selectedRole = roles.find((one) => one.id === roleId);
  const told = ending === run?.id ? "after_steps" : run?.stopPolicy;
  const item = model?.items.find((one) => one.slug === slug);
  const items = model?.stages.find((one) => one.name === stage)?.items;
  const area = model?.areas.find((one) => one.id === areaId);
  const only = React.useMemo(() => area && new Set(area.items.map((one) => one.slug)), [area]);
  const reports = focus === "reports" && model?.reports.length > 0;
  const metrics = focus === "metrics" && run && model;
  const sheet = (focus === "start" && list.data) || (focus === "logs" && run) || reports || metrics || selectedRole || item || items || area;
  const covered = Boolean(sheet) && width < COVERED * parseFloat(getComputedStyle(document.documentElement).fontSize);
  const open = useOpener(body, Boolean(sheet));

  const openPanel = (focus) => {
    open();
    show((at) => ({ ...at, focus }));
  };
  const openRole = (id) => {
    open();
    show({ ...CLOSED, roleId: id });
  };
  const saveRole = (id, patch, onDone) => {
    act({ action: "role", role: id, ...patch }, onDone);
  };
  const openStage = (stage) => {
    open(stage);
    show({ ...CLOSED, stage });
  };
  const closeSheet = () => show(CLOSED);
  const openArea = (id) => {
    if (id === areaId) return closeSheet();
    open();
    show({ ...CLOSED, areaId: id });
  };
  /** `list`: the stage whose list it was chosen from. `at`: the stage its mark is in; none from the list of an area. */
  const openItem = (slug, { list = "", at = list } = {}) => {
    open(at);
    show({ ...CLOSED, areaId: at ? "" : areaId, stage: list, slug });
  };
  /** One step back: from the logs to what was open, from an item to the list it came from. */
  const stepBack = () => {
    if (stopAnchor) setStopAnchor(null);
    else if (focus) show((at) => ({ ...at, focus: "" }));
    else if (slug && (items || area)) show((at) => ({ ...at, slug: "" }));
    else closeSheet();
  };
  const stop = (body) => {
    stopAnchor.trigger.focus();
    stopping.current = true;
    act({ ...body, run: run.id }, () => body.policy === "after_steps" && setEnding(run.id));
  };
  // Stop goes away with the run it stopped; what stands in its place is Resume.
  React.useLayoutEffect(() => {
    if (live || !stopping.current) return;
    stopping.current = false;
    if (document.activeElement === document.body) resume.current?.querySelector("button")?.focus();
  }, [live]);

  const failure = list.error || detail.error || error || run?.error;
  const badge = run && badgeOf(run, model, ending === run.id);
  return (
    <Pane full={full} close={(stopAnchor || sheet) && stepBack}>
      <style>{swarmCss + chartsCss + agentsCss}</style>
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
          <>
            {run && (
              <span className="ad-badge" data-live={live || undefined}>
                <Pill color={badge.tone}>{badge.text}</Pill>
              </span>
            )}
            <div className="ad-view-seg" role="tablist" aria-label="Spur view">
              <button
                type="button"
                role="tab"
                aria-selected={screen === "swarm"}
                onClick={() => {
                  setScreen("swarm");
                  if (roleId) closeSheet();
                }}
              >
                Swarm
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={screen === "agents"}
                onClick={() => {
                  setScreen("agents");
                  if (!roleId) closeSheet();
                }}
              >
                Agents
              </button>
            </div>
          </>
        }
      >
        {run && <IconButton icon="terminal" label="Logs" onClick={() => openPanel("logs")} />}
        {run?.resumable && (
          <span ref={resume}>
            <IconButton icon="play" label="Resume Run" disabled={busy} onClick={() => act({ action: "resume", run: run.id })} />
          </span>
        )}
        {live && run.cancellable && (
          <IconButton
            icon={run.paused ? "play" : "pause"}
            label={run.paused ? "Resume Paused Run" : "Pause Run"}
            disabled={busy}
            onClick={() => act({ action: run.paused ? "unpause" : "pause", run: run.id })}
          />
        )}
        {live && run.cancellable && (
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
        {current && <IconButton className="tv-icon ad-start" icon="plus" label="Start Run" onClick={() => openPanel("start")} />}
      </ContextBar>
      {stopAnchor && run && (
        <ContextMenu anchor={stopAnchor} close={closeMenu} items={stopChoices(told, stop)} />
      )}

      {failure && <ErrorBar message={failure} />}

      <div className="tv-body" ref={body}>
        <CanvasRegion chat={chat} inert={covered}>
          {screen === "agents" ? (
            <div className="ad-page">
              <div className="ad-screen">
                <AgentsGraph
                  roles={roles}
                  defaultProvider={run?.saved?.provider ?? list.data?.provider ?? ""}
                  selected={roleId}
                  onSelect={openRole}
                />
              </div>
            </div>
          ) : model?.items.length > 0 ? (
            <div className="ad-page">
              <div className="ad-screen">
                <Telemetry
                  run={run}
                  model={model}
                  facet={facet}
                  onFacet={setFacet}
                  area={areaId}
                  onArea={openArea}
                  onReports={() => openPanel("reports")}
                  onMetrics={() => openPanel("metrics")}
                />
                {/* Read out when it changes, so it holds no number that changes by itself. */}
                <div className="ad-said" role="status">
                  {model.trunk.suite?.ok === false && `The complete suites failed on ${model.trunk.name}.`}
                </div>
                <div className="ad-said" role="status">
                  {run.paused ? "The run is paused until resumed." : TOLD[told]?.[live ? 0 : 1]}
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
                  <Charts run={run} live={live} onMetrics={() => openPanel("metrics")} />
                </div>
                <LiveBar latest={model.latest} live={live} onItem={(name) => openItem(name)} />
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
                {!current && list.data && (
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
        ) : focus === "logs" && run ? (
          <Sheet title="Logs" meta={logsMeta(run)} close={closeSheet}>
            <Logs run={run} />
          </Sheet>
        ) : reports ? (
          <Sheet title="Reports" close={closeSheet}>
            <Reports reports={model.reports} />
          </Sheet>
        ) : metrics ? (
          <Sheet title="Metrics" close={closeSheet}>
            <MetricsDetail run={run} model={model} />
          </Sheet>
        ) : selectedRole ? (
          <Sheet title={`${selectedRole.name} Agent`} close={closeSheet}>
            <RoleDetail
              role={selectedRole}
              roles={roles}
              defaultProvider={run?.saved?.provider ?? list.data?.provider ?? ""}
              providers={list.data?.providers ?? []}
              availableSkills={list.data?.skills ?? []}
              busy={busy}
              onSave={saveRole}
              onSelectRole={openRole}
            />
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
