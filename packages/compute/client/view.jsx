import { Workflow } from "../../../scripts/plugin-viewers/workflow.jsx";
import { Section, Log, ErrorBar, IconButton } from "../../../scripts/plugin-viewers/parts.jsx";
import { useJson, useAction } from "../../../scripts/plugin-viewers/data.js";
import { query, duration } from "../../../scripts/plugin-viewers/format.ts";
const endpoint = "api/tack/compute";
const terminal = new Set(["completed", "failed", "cancelled", "lost"]);
const resultsDir = (job) =>
  job.ref && job.ref.run_id ? `${job.projectRoot}/.molq/jobs/${job.ref.run_id}` : job.projectRoot;

function resources(job) {
  const r = job.spec?.resources || {};
  return [
    r.nodes && r.nodes + " node" + (r.nodes === 1 ? "" : "s"),
    r.cpus_per_task && r.cpus_per_task + " CPU / task",
    ...(Array.isArray(r.accelerators)
      ? r.accelerators.map(
          (a) => a.quantity + " " + String(a.kind).toUpperCase() + (a.scope === "per_node" ? " / node" : ""),
        )
      : []),
    Number(r.memory_bytes) > 0 && (Number(r.memory_bytes) / 2 ** 30).toFixed(1) + " GiB",
    r.time_limit_seconds && Math.round(r.time_limit_seconds / 60) + " min limit",
  ]
    .filter(Boolean)
    .join("  ·  ");
}

function Job({ job, refresh }) {
  const [logs, set] = React.useState(null);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const { act, error, busy } = useAction(endpoint, refresh);
  const live = !terminal.has(job.state);
  return (
    <>
      {(error || job.error) && <ErrorBar message={error || job.error} />}
      <Section label="Job">
        {job.label}
        <p className="tv-mono">{[job.id, job.cluster, job.rawState, job.plugin].filter(Boolean).join(" · ")}</p>
        {resources(job)}
        {job.ref?.native_id && <p>Scheduler job · {job.ref.native_id}</p>}
        <div className="tv-row">
          <IconButton
            icon="terminal"
            label={logs === null ? "Output" : "Hide output"}
            disabled={busy}
            onClick={() => (logs === null ? act({ action: "logs", job: job.id }, (r) => set(r.text)) : set(null))}
          />
          {live ? (
            <IconButton
              icon="stop"
              label="Cancel job"
              data-role="destructive"
              disabled={busy}
              onClick={() => act({ action: "cancel", job: job.id })}
            />
          ) : confirmDelete ? (
            <>
              <button
                type="button"
                className="tv-destructive-solid"
                disabled={busy}
                onClick={() => {
                  setConfirmDelete(false);
                  act({ action: "delete", jobs: [job.id] });
                }}
              >
                Confirm delete
              </button>
              <button type="button" className="tv-plain" disabled={busy} onClick={() => setConfirmDelete(false)}>
                Keep
              </button>
            </>
          ) : (
            <button
              type="button"
              className="tv-destructive"
              title="Remove from ledger and keep staged results on disk"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
            >
              Delete
            </button>
          )}
        </div>
        {logs !== null && <Log>{logs || "(empty)"}</Log>}
      </Section>
      <Section label="Results">
        <Log>{resultsDir(job)}</Log>
      </Section>
      {job.diagnostic && (job.unconfirmed || (!live && job.state !== "completed")) && (
        <Section label={job.unconfirmed ? "Not confirmed by molq yet" : "Scheduler diagnostic"}>
          <Log>{JSON.stringify(job.diagnostic, null, 2)}</Log>
        </Section>
      )}
    </>
  );
}
export default function Compute(props) {
  const [id, choose] = React.useState("");
  const { data, error, refresh } = useJson(
    query(endpoint, props.back ? null : { session: props.sessionId }),
    props.revision,
    5000,
  );
  const jobs = data?.jobs ?? [];
  const job = jobs.find((j) => j.id === id) ?? jobs.find((j) => !terminal.has(j.state)) ?? jobs[0];
  return (
    <Workflow
      {...props}
      key={job?.id}
      label="Job"
      current={job}
      items={jobs.map((j) => ({ id: j.id, label: j.id + " › " + j.label }))}
      choose={choose}
      refresh={refresh}
      error={error}
      empty={!data ? "Loading…" : props.back ? "No compute jobs recorded." : "No compute job in this session."}
      status={job?.state}
      meta={job && [job.cluster, job.plugin, duration(job.submittedAt, job.endedAt)].join(" · ")}
      job={
        job && {
          id: job.id,
          name: job.label,
          kind: "Job",
          status: job.state,
          detail: job.error || resources(job) || job.rawState || job.cluster,
        }
      }
    >
      {job && <Job job={job} refresh={refresh} />}
    </Workflow>
  );
}
