import { runState } from "../../../scripts/plugin-viewers/state.ts";
import {
  Field,
  TextArea,
  Select,
  Pane,
  ContextBar,
  Band,
  Trail,
  Steps,
  Step,
  Pill,
  Picker,
  Inspector,
  Section,
  Table,
  Log,
  IconButton,
  EmptyState,
  ErrorBar,
  Reference,
  insertInChat,
} from "../../../scripts/plugin-viewers/parts.jsx";
import { Canvas, CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration, query } from "../../../scripts/plugin-viewers/format.ts";
import { board, grouped, speeds } from "./model.ts";
import { Pace, PaceDetail } from "./pace.jsx";
import { Series } from "./series.jsx";

const endpoint = "api/tack/autodev";
function Start({ data, sessionId, close, select, refresh }) {
  const workflow = data.autodev;
  const { act, busy, error, fail } = useAction(endpoint, refresh);
  function submit(e) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    try {
      const args = JSON.parse(form.get("args") || "{}");
      const strategy = form.get("strategy");
      if (strategy) args.pipeline = String(strategy).split(",");
      if (form.get("gpus")) args.compute = { ...args.compute, gpu_budget: Number(form.get("gpus")) };
      act({ action: "run", session: sessionId, provider: form.get("provider"), args }, (result) => {
        select(result.runId);
        close();
      });
    } catch (e) {
      fail(e.message);
    }
  }
  return (
    <Inspector title="Start a run" label="Autodev" meta={workflow.name} close={close}>
      <Section>
        {workflow.description}
        <p>{workflow.whenToUse}</p>
        {workflow.problem ? (
          <ErrorBar message={workflow.problem} />
        ) : (
          <form className="tv-form" onSubmit={submit}>
            <label>
              Pipeline
              <Select name="strategy" defaultValue="">
                <option value="">Use JSON or classic workflow</option>
                <option value="opt">Optimize existing code</option>
                <option value="dev">Develop a capability</option>
                <option value="dev,opt">Develop, verify, then optimize</option>
              </Select>
            </label>
            <label>
              Args (JSON object)
              <TextArea name="args" defaultValue="{}" spellCheck={false} />
            </label>
            <label>
              GPUs in use at the same time
              <Field name="gpus" type="number" min="0" step="1" />
            </label>
            <label>
              Worker provider
              <Select name="provider" defaultValue={data.provider}>
                {[...new Set([data.provider, ...data.providers])].map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </Select>
            </label>
            {error && <ErrorBar message={error} />}
            <button className="tv-primary" disabled={busy || !sessionId}>
              Start run
            </button>
            {!sessionId && "Open a conversation first."}
          </form>
        )}
      </Section>
      {workflow.phases && <Section label="Phases">{workflow.phases.join(" · ")}</Section>}
    </Inspector>
  );
}
function Item({ row, close, inputActions }) {
  const { item, trail } = row;
  return (
    <Inspector
      label="Item"
      title={item.slug}
      mono
      status={row.status}
      meta={[item.round && "Census " + item.round, item.area, row.meta].filter(Boolean).join(" · ")}
      close={close}
      actions={
        inputActions && <Reference onClick={() => insertInChat(inputActions, item.slug + " ")} />
      }
    >
      {item.speeds.length > 0 && (
        <Section label="Speed">
          <Table
            columns={["Backend", "Measured", "Required", "Gate"]}
            rows={speeds(item).map((s) => [
              s.backend,
              s.ratio.toFixed(2) + "× " + s.than,
              s.target === undefined ? "—" : "≥ " + s.target + "×",
              s.met === undefined ? "—" : <Pill status={s.met ? "Met" : "Below target"} />,
            ])}
          />
        </Section>
      )}
      <Steps steps={trail} />
      <Section label="Needs">
        {item.note || "No outstanding note."}
        <div className="tv-meta">
          {Object.entries(item.needs)
            .map(([name, value]) => name + " ≥ " + value + "×")
            .join(" · ")}
        </div>
      </Section>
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
      label={phase ? "Phase" : "Run logs"}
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
            <button key={p.phase} className="tv-line" data-current={p === phase} onClick={() => pick(p.phase)}>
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
  const [chosen, select] = React.useState(""),
    [focus, show] = React.useState("");
  const list = useJson(query(endpoint, !back && sessionId ? { session: sessionId } : null), revision, 3000);
  const runs = list.data?.runs ?? [];
  const current = runs.find((r) => r.id === chosen) ?? runs.find((r) => r.status === "running") ?? runs[0];
  // A run that ended does not change any more.
  const detail = useJson(current && query(endpoint, { run: current.id }), current?.status, current?.status === "running" ? 3000 : 0);
  const run = detail.data?.run;
  const { act, error, busy } = useAction(endpoint, list.refresh);
  const series = run?.saved?.args?.pipeline !== undefined;
  const progress = run?.progress,
    phases = progress?.phases ?? [];
  const at = Math.max(
    0,
    phases.findIndex((p) => p.phase === run.phase || p.status === "running"),
  );
  const { items, tallies } = progress ? board(progress, run.agents) : { items: [], tallies: [] };
  const groups = grouped(items);
  const item = items.find((r) => r.id === focus);
  const phase = phases.find((p) => p.phase === focus);
  const close = () => show("");
  const failure = list.error || detail.error || error || run?.error;
  return (
    <Pane full={full} close={focus && close}>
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
                close();
              }}
            />
          )
        }
        status={run && <Pill status={run.status} />}
        meta={
          run &&
          [duration(run.startedAt, run.endedAt), run.agents.length + " calls", run.saved?.provider]
            .filter(Boolean)
            .join(" · ")
        }
      >
        {run && <IconButton icon="terminal" label="Run logs" onClick={() => show("logs")} />}
        {run?.cancellable && run.status === "running" && (
          <IconButton
            icon="stop"
            label="Cancel run"
            data-role="destructive"
            disabled={busy}
            onClick={() => act({ action: "cancel", run: run.id })}
          />
        )}
        {run?.resumable && (
          <IconButton
            icon="play"
            label="Carry on this run"
            disabled={busy}
            onClick={() => act({ action: "resume", run: run.id })}
          />
        )}
        {current && list.data.autodev && <IconButton icon="plus" label="Start a run" onClick={() => show("start")} />}
      </ContextBar>
      {phases.length > 0 && (
        <Band tallies={series ? [] : tallies} progress={runState(run.status, phases)}>
          <Trail
            steps={phases.map((p) => p.status)}
            names={phases.map((p) => p.phase)}
            onPick={(i) => show(phases[i].phase)}
          />
          <div>
            <div className="tv-strong tv-clip">{phases[at].phase}</div>
            <div className="tv-meta tv-clip">
              phase {at + 1} of {phases.length}{series ? "" : " · census " + progress.wave}
              {progress.maxWaves ? " of " + progress.maxWaves : ""}
            </div>
          </div>
        </Band>
      )}
      {run?.pace && run.agents.length > 0 && <Pace pace={run.pace} live={run.status === "running"} open={() => show("pace")} />}
      {failure && <ErrorBar message={failure} />}
      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {series ? <Series run={run} pick={show} /> : items.length ? (
            <Canvas
              key={run.id}
              groups={groups}
              full={full}
              selected={item?.id}
              open={show}
              renderRow={(row) => (
                <span className="tv-lane">
                  <span>
                    <span className="tv-clip tv-mono tv-strong">{row.name}</span>
                    <span className="tv-meta tv-clip">{row.meta}</span>
                  </span>
                </span>
              )}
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
                  <button className="tv-primary" onClick={() => show("start")}>
                    Start a run
                  </button>
                )}
              </EmptyState>
            )
          )}
        </CanvasRegion>
        {focus === "start" && list.data && (
          <Start data={list.data} sessionId={sessionId} close={close} select={select} refresh={list.refresh} />
        )}
        {(focus === "logs" || phase) && run && <Run run={run} phase={phase} close={close} pick={show} />}
        {focus === "pace" && run?.pace && <PaceDetail pace={run.pace} live={run.status === "running"} close={close} />}
        {item && <Item row={item} inputActions={inputActions} close={close} />}
      </div>
    </Pane>
  );
}
