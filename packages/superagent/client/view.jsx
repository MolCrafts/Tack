import {
  Field,
  TextArea,
  Select,
  Pane,
  ContextBar,
  Band,
  Trail,
  Steps,
  Pill,
  Picker,
  Inspector,
  Section,
  Log,
  Icon,
  IconButton,
  EmptyState,
  ErrorBar,
} from "../../../scripts/plugin-viewers/parts.jsx";
import { Canvas, CanvasRegion } from "../../../scripts/plugin-viewers/canvas.jsx";
import { useAction, useJson } from "../../../scripts/plugin-viewers/data.js";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import { steps, stripAnsi, short, clock, ago, isActive, originOf, KIND, refOf, DAY, stage } from "./model.ts";
const endpoint = "api/superagent";
function webOrigin(task) {
  try {
    return new URL(task.url).origin;
  } catch {
    return "https://github.com";
  }
}
const prUrl = (task) => `${webOrigin(task)}/${task.repo}/pull/${task.isPr ? task.number : task.prNumber}`;
const commitUrl = (task, sha) => `${webOrigin(task)}/${task.repo}/commit/${sha}`;
const NOTE = {
  mention: "mention",
  labeled: "label",
  review: "review",
  checks_failed: "CI failed",
  enqueue: "from Tack",
  opened: "new issue",
  pushed: "new commits",
  branch_failed: "branch red",
};
const OUTCOME = {
  ready: "done",
  waiting: "asked a person",
  blocked: "blocked",
  failed: "failed",
  interrupted: "interrupted",
  stalled: "stalled",
};
function Ask({ config, repo, close, refresh, open }) {
  const { act, busy, error, fail } = useAction(endpoint, refresh);
  function submit(event) {
    event.preventDefault();
    const form = Object.fromEntries(new FormData(event.currentTarget));
    if (!form.instruction.trim()) return fail("Say what to do.");
    act({ ...form, number: Number(form.number), action: "enqueue" }, () => open(form.repo + "#" + form.number));
  }
  return (
    <Inspector title="Ask on an issue" label="Request" close={close}>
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
            Issue / PR #<Field name="number" type="number" min="1" required />
          </label>
          <label>
            What to do
            <TextArea name="instruction" required />
          </label>
          <label>
            Worker
            <Select name="driver" defaultValue={config.defaultDriver}>
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
            </Select>
          </label>
          Same as commenting {config.trigger} on it.
          {error && <ErrorBar message={error} />}
          <button disabled={busy} className="tv-primary">
            Queue task
          </button>
        </form>
      </Section>
    </Inspector>
  );
}
function Task({ task, close, refresh, now }) {
  const { act, busy, error } = useAction(endpoint, refresh);
  const run = (action) => act({ action, task: task.key });
  const pr = task.isPr ? task.number : task.prNumber;
  return (
    <Inspector
      label={KIND[originOf(task)]}
      title={task.title || task.key}
      status={stage(task, now)}
      close={close}
      meta={
        <>
          {[task.repo, refOf(task), task.branch].filter(Boolean).join(" · ")}
          {task.pushedSha && (
            <>
              {" "}
              ·{" "}
              <a target="_blank" rel="noreferrer" href={commitUrl(task, task.pushedSha)}>
                {short(task.pushedSha)}
              </a>
            </>
          )}
          {pr !== undefined && (
            <>
              {" "}
              →{" "}
              <a target="_blank" rel="noreferrer" href={prUrl(task)}>
                PR #{pr}
              </a>
            </>
          )}
        </>
      }
      actions={
        <>
          {task.url && (
            <a
              className="tv-icon"
              href={task.url}
              target="_blank"
              rel="noreferrer"
              title="Open on GitHub"
              aria-label="Open on GitHub"
            >
              <Icon name="external" />
            </a>
          )}
          {task.stage !== "running" && task.stage !== "done" && (
            <IconButton icon="refresh" label="Run again" disabled={busy} onClick={() => run("retry")} />
          )}
          {isActive(task) && <IconButton icon="stop" label="Cancel task" disabled={busy} onClick={() => run("cancel")} />}
        </>
      }
    >
      {(error || task.lastError) && <ErrorBar message={error || task.lastError} />}
      <Steps steps={steps(task, now)} />
      {task.summary && <Section label="Summary">{task.summary}</Section>}
      {task.live && (
        <Section label={"Live · " + task.live.driver + " · " + duration(task.live.startedAt)}>
          <Log live>
            {task.live.events
              .map((e) => clock(e.at) + " " + (e.type === "message" ? "" : e.type + " ") + stripAnsi(e.text))
              .join("\n") || "Starting the worker…"}
          </Log>
        </Section>
      )}
      <Section label="Attempts">
        {[
          task.driver,
          task.attempts + " attempt" + (task.attempts === 1 ? "" : "s"),
          task.failures > 0 && task.failures + " failed in a row",
          task.transientFailures > 0 && task.transientFailures + " GitHub/network retries",
        ]
          .filter(Boolean)
          .join(" · ")}
        {task.history.toReversed().map((a) => (
          <p key={a.n}>
            #{a.n} · {OUTCOME[a.outcome] ?? a.outcome ?? "running"} · {duration(a.startedAt, a.endedAt)}
            <br />
            {a.error ?? a.summary}
          </p>
        ))}
      </Section>
      <Section label="Asked">
        {task.notes.toReversed().map((n) => (
          <p key={n.triggerId}>
            {[
              NOTE[n.kind] ?? n.kind,
              n.actor && "@" + n.actor,
              ago(n.at, now),
              task.pending.includes(n.triggerId) && "pending",
            ]
              .filter(Boolean)
              .join(" · ")}
            <br />
            {stripAnsi(n.body)}
          </p>
        ))}
      </Section>
    </Inspector>
  );
}
const watches = [
  ["ci", "Fix CI", "ci"],
  ["pullRequests", "Review PRs", "review"],
  ["issues", "Reply", "reply"],
];
const enabled = (w, k) => (k === "ci" ? w?.ci?.length : w?.[k]);
function Row({ name, task, status, trail }) {
  return (
    <span className="tv-lane tv-task" style={{ "--intervals": trail.length - 1 }}>
      <span>
        <span className="tv-row">
          <span className="tv-label">{KIND[originOf(task)]}</span>
          <span className="tv-clip tv-mono">{refOf(task)}</span>
        </span>
        <span className="tv-clip tv-strong">{name}</span>
      </span>
      <Trail
        steps={trail.map((s) => s.status)}
        names={trail.map((s, i) => (i === 0 ? "Trigger" : s.title.endsWith(" posted") ? "Posted" : s.title))}
      />
      <span>
        <Pill status={status} />
        <span className="tv-wide tv-meta tv-clip">
          {task.lastError || task.summary || trail.find((s) => s.status === "running")?.elapsed}
        </span>
      </span>
    </span>
  );
}
function Off() {
  return (
    <EmptyState>
      Superagent is switched off.
      <details>
        <summary>Details</summary>Enable it with a deployment patch and restart.
        <Log>{`- id: tack-superagent
  disabled: false
  config:
    auth: app
    botLogin: your-app[bot]
    trigger: "@your-app"
    github:
      appId: <app-id>
      privateKeyFile: <key-file>
    webhookPath: ""

tack web --patch superagent.patch.yml`}</Log>
      </details>
    </EmptyState>
  );
}
export default function Superagent({ full, chat, back, revision }) {
  const [repo, select] = React.useState(""),
    [focus, show] = React.useState(""),
    [expanded, expand] = React.useState([]);
  const { data, error, status, refresh } = useJson(endpoint, revision, 3000);
  const action = useAction(endpoint, refresh);
  const close = () => show("");
  if (!data)
    return (
      <Pane full={full}>
        {back && <ContextBar back={back} />}
        {status === 404 ? <Off /> : error ? <ErrorBar message={error} /> : <EmptyState>Loading…</EmptyState>}
      </Pane>
    );
  const { config, paused, watch, health, tasks, effects } = data;
  const now = Date.now(),
    midnight = new Date(now).setHours(0, 0, 0, 0);
  const today = (t) => t.stage === "done" && t.updatedAt >= midnight;
  const visible = tasks.filter((t) => (!repo || t.repo === repo) && (isActive(t) || now - t.updatedAt < 7 * DAY));
  const repos = [...new Set([...config.repos, ...tasks.map((t) => t.repo)])];
  const shown = repos.filter((r) => !repo || r === repo);
  const groups = shown
    .map((r) => {
      const list = visible.filter((t) => t.repo === r);
      const done = list.filter(today);
      const items = list
        .filter((t) => expanded.includes(r) || !today(t) || t === done[0])
        .map((task) => ({
          id: task.key,
          name: task.title || task.key,
          task,
          trail: steps(task, now),
          status: stage(task, now),
          height: 64,
        }));
      if (done.length > 1 && !expanded.includes(r)) {
        const name = done.length - 1 + " more done today";
        items.push({
          id: "more:" + r,
          name,
          placeholder: (
            <span className="tv-row">
              <Icon name="check" /> {name}
              <span className="tv-grow" />
              <Icon name="chevron-down" />
            </span>
          ),
          height: 42,
        });
      }
      return {
        label: (
          <span className="tv-row tv-repo">
            <Icon name="branch" />
            {r}
            <span className="tv-meta tv-clip">
              {watches
                .filter(([k]) => enabled(watch[r], k))
                .map(([k, label]) => (k === "ci" ? "CI on " + watch[r].ci.join(", ") : label))
                .join(" · ")}
            </span>
          </span>
        ),
        items,
      };
    })
    .filter((g) => g.items.length);
  const task = visible.find((t) => t.key === focus);
  const tallies = [
    { status: "running", label: "working", count: visible.filter((t) => t.stage === "running").length },
    { status: "waiting", count: visible.filter((t) => ["waiting", "queued"].includes(t.stage)).length },
    { status: "done", label: "done today", count: visible.filter(today).length },
  ];
  const errors = [
    action.error,
    health.pollError && "GitHub polling failed " + health.pollFailures + "× in a row\n" + health.pollError,
    health.tickError,
    ...shown.map((r) => watch[r]?.error && r + " · WORKFLOW.md cannot be read\n" + watch[r].error),
    effects.failed.length &&
      effects.failed.length +
        " GitHub writes failed\n" +
        effects.failed.map((e) => [e.kind, e.taskKey, e.error].join(" · ")).join("\n"),
  ].filter(Boolean);
  return (
    <Pane full={full} close={focus && close}>
      <ContextBar
        back={back}
        picker={
          <Picker
            label="Repository"
            items={[{ id: "", label: "All repositories" }, ...repos.map((id) => ({ id }))]}
            value={repo}
            select={(r) => {
              select(r);
              close();
            }}
          />
        }
        status={<Pill status={paused ? "Paused" : health.pollError ? "Polling failed" : "Watching"} />}
        meta={(health.lastPollAt ? "checked " + ago(health.lastPollAt, now) : "not checked yet") + " · " + config.botLogin}
      >
        <IconButton
          icon={paused ? "play" : "pause"}
          label={paused ? "Resume" : "Pause"}
          disabled={action.busy}
          onClick={() => action.act({ action: paused ? "resume" : "pause" })}
        />
        <IconButton icon="plus" label="Ask on an issue" disabled={!config.repos.length} onClick={() => show("ask")} />
      </ContextBar>
      <Band tallies={tallies}>
        {watches.map(([k, label, origin]) => (
          <span className="tv-chip tv-meta" key={k}>
            {label}{" "}
            <strong>
              {shown.some((r) => enabled(watch[r], k))
                ? visible.filter((t) => isActive(t) && originOf(t) === origin).length
                : "off"}
            </strong>
          </span>
        ))}
      </Band>
      {errors.length > 0 && <ErrorBar message={errors.join("\n")} />}
      <div className="tv-body">
        <CanvasRegion chat={chat}>
          {groups.length ? (
            <Canvas
              groups={groups}
              key={repo}
              full={full}

              selected={focus}
              renderRow={(row) => <Row {...row} />}
              open={(id) => (id.startsWith("more:") ? expand([...expanded, id.slice(5)]) : show(id))}
            />
          ) : (
            <EmptyState>No recent tasks.</EmptyState>
          )}
        </CanvasRegion>
        {focus === "ask" && (
          <Ask
            config={config}
            repo={repo}
            refresh={refresh}
            close={close}
            open={(key) => {
              select("");
              show(key);
            }}
          />
        )}
        {task && <Task key={task.key} task={task} close={close} now={now} refresh={refresh} />}
      </div>
    </Pane>
  );
}
