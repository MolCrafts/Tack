import { Workflow } from "../../../scripts/plugin-viewers/workflow.jsx";
import { Field, TextArea, Section, Log, ErrorBar, IconButton } from "../../../scripts/plugin-viewers/parts.jsx";
import { useJson, useAction } from "../../../scripts/plugin-viewers/data.js";
import { query } from "../../../scripts/plugin-viewers/format.ts";
const endpoint = "api/tack/taskforge";
const live = new Set(["pending", "running", "waiting-jobs", "idle"]);
function Item({ entry, refresh }) {
  const { dir, running, item } = entry;
  const at = { dir, item: item.id };
  const { act, busy, error } = useAction(endpoint, refresh);
  function send(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = form.elements.reply.value.trim(),
      decision = form.elements.decision.value.trim();
    if (text) act({ action: "reply", ...at, text, ...(decision && { decision }) }, () => form.reset());
  }
  return (
    <>
      {error && <ErrorBar message={error} />}
      <Section label={item.id}>
        {[item.status, item.turns + " turns", item.signal, "delivery " + item.delivery, !running && "batch not running"]
          .filter(Boolean)
          .join(" · ")}
        <p className="tv-mono">{item.task}</p>
        {item.note}
      </Section>
      {item.lastTurn && (
        <Section label="Last turn">
          {item.lastTurn.at} · {item.lastTurn.status}
          {item.lastTurn.error && <ErrorBar message={item.lastTurn.error} />}
          {item.lastTurn.answer && <Log>{item.lastTurn.answer}</Log>}
        </Section>
      )}
      <Section label="Message">
        <form className="tv-form" onSubmit={send}>
          <label>
            Reply
            <TextArea
              name="reply"
              aria-label="Reply"
              required
              placeholder={item.status === "needs-user" ? "Your answer to the controller" : "A message to the controller"}
            />
          </label>
          <label>
            Decision id (optional)
            <Field name="decision" />
          </label>
          <div className="tv-row">
            <button className="tv-primary" disabled={busy}>
              Send
            </button>
            {live.has(item.status) && (
              <IconButton
                icon="stop"
                label="Cancel item"
                data-role="destructive"
                disabled={busy}
                onClick={() => act({ action: "cancel", ...at })}
              />
            )}
          </div>
        </form>
      </Section>
    </>
  );
}
export default function Taskforge(props) {
  const [id, choose] = React.useState("");
  const { data, error, refresh } = useJson(
    query(endpoint, props.back ? null : { session: props.sessionId }),
    props.revision,
    5000,
  );
  const entries = props.back
    ? data?.batches.flatMap((b) => b.items.map((item) => ({ batch: b.name, dir: b.dir, running: b.running, item })))
    : data?.items;
  const items = (entries ?? []).map((e) => ({
    ...e,
    id: JSON.stringify([e.dir, e.item.id]),
    label: e.batch + " › item=" + e.item.id,
  }));
  const row = items.find((r) => r.id === id) ?? items.find((r) => live.has(r.item.status)) ?? items[0];
  const request = useJson(row && query(endpoint, { journal: "1", dir: row.dir, item: row.item.id }), data);
  const journal = request.data?.journal;
  return (
    <Workflow
      {...props}
      key={row?.id}
      label="Batch item"
      current={row}
      items={items}
      choose={choose}
      refresh={refresh}
      error={error || request.error}
      tabs={["Workflow", "Knowledge", "Assets"]}
      journal={journal}
      status={row?.item.status}
      meta={
        row &&
        [journal?.execution, row.item.delivery, row.item.note || row.item.lastTurn?.error || row.item.signal]
          .filter(Boolean)
          .join(" · ")
      }
      empty={
        !data || (row && !request.data)
          ? "Loading…"
          : row
            ? "No journal recorded for this item."
            : props.back
              ? "No batch items."
              : "No item belongs to this session."
      }
    >
      {row && <Item entry={row} refresh={refresh} />}
    </Workflow>
  );
}
