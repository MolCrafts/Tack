// The monitor of Rein's GitHub bot: health, repositories and activity, and a searchable table of tasks.
import {
  ContextBar,
  EmptyState,
  ErrorBar,
  Field,
  Icon,
  Inspector,
  Log,
  Pane,
  Picker,
  Pill,
  Section,
  Select,
  Steps,
  Tabs,
  TextArea,
} from "../../../scripts/plugin-viewers/parts.jsx";
import {
  ActivityRiver,
  ClusterMatrix,
  MetricStrip,
  MissionHeader,
  MissionShell,
  RailBack,
  RailCard,
  StreamTable,
  TickerList,
  TriageRail,
  ValveList,
  missionCss,
} from "../../../scripts/plugin-viewers/mission.jsx";
import { CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import {
  KIND,
  MONITOR_COLUMNS,
  ago,
  buildReinModel,
  clock,
  isActive,
  stage,
  steps,
  stripAnsi,
} from "./model.ts";

const endpoint = "api/rein";
const VIEWS = ["Monitor", "Tasks"];

const NOTE = {
  mention: "mention",
  enqueue: "by hand",
  opened: "new issue",
  pushed: "new commits",
};

function Ask({ config, repo, close, refresh, open }) {
  const { act, busy, error, fail } = useAction(endpoint, refresh);

  function submit(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!String(form.instruction || "").trim()) return fail("Say what to answer or review.");
    act({ ...form, number: Number(form.number), action: "enqueue" }, () => open(form.repo + "#" + form.number));
  }

  return (
    <Inspector title="Ask on an Issue or PR" label="New Request" close={close}>
      <Section>
        <form className="tv-form" onSubmit={submit}>
          <label>
            Repository
            <Select name="repo" defaultValue={repo || config.repos[0]}>
              {config.repos.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </Select>
          </label>
          <label>
            Issue / PR #
            <Field name="number" type="number" min="1" placeholder="419" required />
          </label>
          <label>
            Question
            <TextArea name="instruction" placeholder="A question, or “review” and what to look at…" required />
          </label>
          <span className="tv-meta">Same as commenting {config.trigger} on it.</span>
          {error && <ErrorBar message={error} />}
          <button type="submit" disabled={busy} className="tv-primary">
            Ask
          </button>
        </form>
      </Section>
    </Inspector>
  );
}

/** Task micro drill-down inside the right TriageRail (no separate modal wall). */
function TaskDetail({ task, onBack, refresh, now }) {
  const { act, busy, error } = useAction(endpoint, refresh);
  const run = (action) => act({ action, task: task.key });

  return (
    <TriageRail ariaLabel={`Task ${task.title || task.key}`}>
      <RailBack label="Back to Overview" onClick={onBack} />

      <RailCard>
        <div className="mc-rail-head">
          <span className="tv-label">
            {KIND[task.mode]} · #{task.number}
          </span>
          <Pill status={stage(task, now)} />
        </div>
        <div className="tv-strong">{task.title || task.key}</div>
        <div className="tv-meta">{task.repo}</div>
        <div className="tv-row" style={{ flexWrap: "wrap", gap: 6, marginTop: 4 }}>
          {task.url && (
            <a
              className="mc-toolbar-btn"
              data-tone="accent"
              href={task.url}
              target="_blank"
              rel="noreferrer"
              style={{ textDecoration: "none" }}
            >
              Open on GitHub
              <Icon name="external" size={12} />
            </a>
          )}
          {task.stage !== "running" && (
            <button type="button" className="mc-toolbar-btn" data-tone="neutral" disabled={busy} onClick={() => run("retry")}>
              Run Again
            </button>
          )}
          {isActive(task) && (
            <button type="button" className="mc-toolbar-btn" data-tone="danger" disabled={busy} onClick={() => run("cancel")}>
              Cancel Task
            </button>
          )}
        </div>
        {(error || task.lastError) && <ErrorBar message={error || task.lastError} />}
      </RailCard>

      <RailCard>
        <Steps steps={steps(task, now)} />
      </RailCard>

      {task.live && (
        <RailCard label={`Live · ${duration(task.live.startedAt)}`}>
          <Log live>
            {task.live.events
              .map((e) => clock(e.at) + " " + (e.type === "message" ? "" : e.type + " ") + stripAnsi(e.text))
              .join("\n") || "Starting the reader…"}
          </Log>
        </RailCard>
      )}

      {task.summary && (
        <RailCard label="Summary">
          <div>{task.summary}</div>
        </RailCard>
      )}

      <RailCard label="Attempts">
        <div className="tv-meta">
          {[
            task.attempts + " attempt" + (task.attempts === 1 ? "" : "s"),
            task.failures > 0 && task.failures + " failed in a row",
            task.transientFailures > 0 && task.transientFailures + " GitHub/network retries",
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
        {task.history.toReversed().map((a) => (
          <div key={a.n} className="mc-inset-box">
            <div className="mc-kv-row">
              <span className="tv-strong">
                #{a.n} · {a.outcome ?? "running"}
              </span>
              <span className="tv-meta">{duration(a.startedAt, a.endedAt)}</span>
            </div>
            {(a.error || a.summary) && <div className="tv-meta">{a.error ?? a.summary}</div>}
          </div>
        ))}
      </RailCard>

      {task.notes.length > 0 && (
        <RailCard label="Asked">
          {task.notes.toReversed().map((n) => (
            <div key={n.triggerId} className="mc-inset-box">
              <div className="tv-meta">
                {[
                  NOTE[n.kind] ?? n.kind,
                  n.actor && "@" + n.actor,
                  ago(n.at, now),
                  task.pending.includes(n.triggerId) && "pending",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
              <div>{stripAnsi(n.body)}</div>
            </div>
          ))}
        </RailCard>
      )}
    </TriageRail>
  );
}

function Off() {
  return (
    <EmptyState>
      The GitHub bot is off. Rein itself works without it: Spur has it review, and a conversation asks it through subagent_rein.
      <details>
        <summary>Switch the bot on</summary>
        It answers mentions and reviews pull requests on GitHub, through a GitHub App of yours. Add a deployment patch and restart.
        <Log>{`- id: tack-rein
  config:
    bot:
      enabled: true
      botLogin: your-app[bot]
      trigger: "@your-app"
      github:
        appId: <app-id>
        privateKeyFile: <key-file>
      webhookPath: ""

tack web --patch rein.patch.yml`}</Log>
      </details>
    </EmptyState>
  );
}

export default function Rein({ full, chat, back, revision }) {
  const [repo, selectRepo] = React.useState("");
  const [view, setView] = React.useState("Monitor");
  const [facet, setFacet] = React.useState("all");
  const [activeValveId, setActiveValveId] = React.useState("");
  const [selectedKey, setSelectedKey] = React.useState("");
  const [showAsk, setShowAsk] = React.useState(false);

  const { data, error, status, refresh } = useJson(endpoint, revision, 3000);
  const action = useAction(endpoint, refresh);
  const [tick, setTick] = React.useState(Date.now);
  React.useEffect(() => {
    const timer = setInterval(() => setTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const now = React.useMemo(() => Date.now(), [data, tick]);
  const model = React.useMemo(() => (data ? buildReinModel(data, repo, now) : null), [data, repo, now]);
  const activeValve = model?.valves.find((v) => v.id === activeValveId) ?? null;

  const filterIds = React.useMemo(() => {
    if (!model || (facet === "all" && !activeValve)) return null;
    const set = new Set();
    for (const item of model.items) {
      if (facet !== "all") {
        if (facet === "queued" && item.column !== "Queued") continue;
        if (facet === "done-today" && !item.isToday) continue;
        if (["working", "blocked"].includes(facet) && item.tone !== facet) continue;
      }
      if (activeValve && !activeValve.slugs.has(item.id)) continue;
      set.add(item.id);
    }
    return set;
  }, [model, facet, activeValve]);

  if (!data || !model) {
    return (
      <Pane full={full}>
        {back && <ContextBar back={back} />}
        {status === 404 ? <Off /> : error ? <ErrorBar message={error} /> : <EmptyState>Loading…</EmptyState>}
      </Pane>
    );
  }

  const { config, paused, watch, health, effects } = data;

  const selectedTask = model.items.find((i) => i.id === selectedKey)?.task ?? null;

  const errors = [
    action.error,
    health.pollError && `GitHub polling failed ${health.pollFailures}× in a row\n${health.pollError}`,
    health.tickError,
    ...model.shownRepos.map((r) => watch[r]?.error && `${r} · WORKFLOW.md: what to watch\n${watch[r].error}`),
    effects.failed.length &&
      `${effects.failed.length} GitHub writes failed\n` +
        effects.failed.map((e) => [e.kind, e.taskKey, e.error].join(" · ")).join("\n"),
  ].filter(Boolean);

  const closeOverlay = () => {
    if (showAsk) setShowAsk(false);
    else if (selectedKey) setSelectedKey("");
  };

  const pulseMeta = [
    `${model.counts.working} active`,
    `${model.counts.doneToday} done today`,
    config.botLogin,
    health.lastPollAt ? `checked ${ago(health.lastPollAt, now)}` : "not checked yet",
  ].join(" · ");

  const shortClock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  return (
    <Pane full={full} close={(showAsk || selectedKey) && closeOverlay}>
      <style>{missionCss}</style>
      <ContextBar
        back={back}
        picker={
          <Picker
            label="Repository"
            items={[{ id: "", label: `All ${model.repos.length} repositories` }, ...model.repos.map((id) => ({ id }))]}
            value={repo}
            select={(r) => {
              selectRepo(r);
              setSelectedKey("");
              setActiveValveId("");
            }}
          />
        }
        status={<Pill status={paused ? "Paused" : health.pollError ? "Polling failed" : "Watching"} />}
        meta={<span className="mc-head-pulse">{pulseMeta}</span>}
      >
        {model.items.length > 0 && <Tabs label="Rein view" tabs={VIEWS} value={view} onChange={setView} />}
        <button
          type="button"
          className="mc-toolbar-btn"
          data-tone="neutral"
          aria-label={paused ? "Resume" : "Pause"}
          title={paused ? "Resume" : "Pause"}
          disabled={action.busy}
          onClick={() => action.act({ action: paused ? "resume" : "pause" })}
        >
          <Icon name={paused ? "play" : "pause"} size={12} />
          <span className="mc-btn-label">{paused ? "Resume" : "Pause"}</span>
        </button>
        <button
          type="button"
          className="mc-toolbar-btn"
          data-tone="accent"
          aria-label="Ask on an issue"
          title="Ask on an issue"
          disabled={!config.repos.length}
          onClick={() => setShowAsk(true)}
        >
          <Icon name="plus" size={13} />
          <span className="mc-btn-label">Ask…</span>
        </button>
      </ContextBar>

      {errors.length > 0 && <ErrorBar message={errors.join("\n")} />}

      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {model.items.length > 0 ? (
            <MissionShell
              stage={
                <>
                  <MissionHeader
                    headline={model.headline}
                    activeFilter={activeValve && `Filter: ${activeValve.title} (${activeValve.value})`}
                    onClearFilter={() => setActiveValveId("")}
                    facets={[
                      ["all", "All tasks", model.counts.all, null],
                      ["working", "Working", model.counts.working, "working"],
                      ["queued", "Queued", model.counts.queued, "waiting"],
                      ...(model.counts.blocked > 0 ? [["blocked", "Blocked", model.counts.blocked, "blocked"]] : []),
                      ["done-today", "Done today", model.counts.doneToday, "merged"],
                    ]}
                    activeFacet={facet}
                    onFacet={setFacet}
                  />

                  {view === "Monitor" && (
                    <>
                      <MetricStrip items={model.metrics} />
                      <ClusterMatrix
                        rowHeader="Repository & WORKFLOW.md Watches"
                        columns={MONITOR_COLUMNS}
                        rows={model.repoRows}
                        filterIds={filterIds}
                        onSelect={setSelectedKey}
                        renderTip={(cell) => (
                          <>
                            <span className="tv-mono tv-strong">
                              {cell.raw.task.repo.split("/").pop()} {cell.raw.ref}
                            </span>{" "}
                            · {cell.raw.kind} · {cell.raw.statusLabel} · {cell.raw.task.title}
                          </>
                        )}
                      />
                      <ActivityRiver
                        label="Activity & Watches"
                        headline={`${model.counts.working} active`}
                        subtitle={`${model.counts.doneToday} resolved today`}
                        slices={model.river.slices}
                        formatSlice={(s) => ({
                          headline: `${s.active} active · ${s.done} resolved`,
                          subtitle: `from ${shortClock(s.from)}, 30 min`,
                        })}
                        startLabel={shortClock(model.river.from)}
                        midLabel="30 min buckets · ←/→ inspect"
                        endLabel="now"
                        rightSlot={
                          <div className="tv-row" style={{ flexWrap: "wrap", gap: 6 }}>
                            {model.watchBadges.map((b) => (
                              <span key={b.label} className="mc-badge-chip">
                                {b.label} <b data-tone={b.tone}>{b.value}</b>
                              </span>
                            ))}
                          </div>
                        }
                      />
                    </>
                  )}

                  {view === "Tasks" && (
                    <StreamTable
                      items={model.items}
                      columns={["Task", "Repository", "Kind", "Status", "Attempts"]}
                      searchLabel="Filter tasks"
                      searchPlaceholder="Search #number, title, repo or kind…"
                      filterIds={filterIds}
                      matchesQuery={(item, q) =>
                        item.id.toLowerCase().includes(q) ||
                        item.ref.toLowerCase().includes(q) ||
                        (item.task.title ?? "").toLowerCase().includes(q) ||
                        item.task.repo.toLowerCase().includes(q) ||
                        item.kind.toLowerCase().includes(q) ||
                        item.statusLabel.toLowerCase().includes(q)
                      }
                      onSelect={setSelectedKey}
                      renderRow={(item) => (
                        <>
                          <td>
                            <span className="tv-strong">{item.task.title || item.id}</span>
                            <div className="tv-meta tv-mono">{item.ref}</div>
                          </td>
                          <td className="tv-meta">{item.task.repo}</td>
                          <td>{item.kind}</td>
                          <td>
                            <Pill status={item.statusLabel} />
                          </td>
                          <td className="tv-mono">{item.task.attempts}</td>
                        </>
                      )}
                    />
                  )}
                </>
              }
              rail={
                selectedTask ? (
                  <TaskDetail task={selectedTask} onBack={() => setSelectedKey("")} refresh={refresh} now={now} />
                ) : (
                  <TriageRail ariaLabel="Overview">
                    <ValveList
                      label="Active Valves"
                      hint="Click to filter matrix"
                      valves={model.valves}
                      activeId={activeValveId}
                      onToggle={(id) => setActiveValveId((cur) => (cur === id ? "" : id))}
                      emptyText={paused ? "The bot is paused." : "Nothing blocked."}
                    />

                    <TickerList
                      label={`Done Today (${model.counts.doneToday})`}
                      rightAction={
                        <button type="button" className="mc-river-link" style={{ padding: "2px 6px" }} onClick={() => setView("Tasks")}>
                          Tasks ›
                        </button>
                      }
                      items={model.doneToday.map((i) => ({
                        id: i.id,
                        title: `${i.task.repo.split("/").pop()} ${i.ref}`,
                        badge: `${i.kind} · ${ago(i.task.updatedAt, now)}`,
                      }))}
                      onSelect={setSelectedKey}
                    />
                  </TriageRail>
                )
              }
            />
          ) : (
            <EmptyState>No recent tasks.</EmptyState>
          )}
        </CanvasRegion>

        {showAsk && (
          <Ask
            config={config}
            repo={repo}
            refresh={refresh}
            close={() => setShowAsk(false)}
            open={(key) => {
              selectRepo("");
              setShowAsk(false);
              setSelectedKey(key);
            }}
          />
        )}
      </div>
    </Pane>
  );
}
