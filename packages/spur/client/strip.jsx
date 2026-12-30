// What stands around the swarm: how the run goes, what waits for its owner, and what happened last.
import { Field, IconButton } from "../../../scripts/plugin-viewers/parts.jsx";
import { Mark } from "./marks.jsx";
import { TONE_NAMES } from "./model.ts";

const { useEffect, useRef } = React;

const SLOT_BARS = 8;
/** More questions than this are one line, or they would push the swarm off the screen. */
const MOST_QUESTIONS = 3;
const DAY = 24 * 3_600_000;
/** The time of day, with the date once that is needed. */
export const stamp = (at) =>
  new Date(at).toLocaleString(undefined, { ...(Date.now() - Date.parse(at) > DAY && { month: "short", day: "numeric" }), hour: "2-digit", minute: "2-digit", second: "2-digit" });

function Slots({ agents: { now, places } }) {
  return (
    <span className="ad-figure">
      Slots
      <span className="ad-slots" aria-hidden="true">
        {Array.from({ length: SLOT_BARS }, (_, i) => (
          <i key={i} data-on={i < Math.round((now / places) * SLOT_BARS) || undefined} />
        ))}
      </span>
      <b>
        {now}/{places}
      </b>
    </span>
  );
}

function Gates({ met, measured, live }) {
  const percent = Math.round((100 * met) / measured);
  return (
    <span className="ad-figure" title={`${met} of ${measured} measured speed gates met`}>
      Gates passed
      <span className="ad-gates" data-live={live || undefined} aria-hidden="true">
        <i style={{ width: `${percent}%` }} />
      </span>
      <b>{percent}%</b>
    </span>
  );
}

function Trunk({ name, suite, waiting, live }) {
  return (
    <span className="ad-figure">
      {suite && (
        <>
          <Mark tone={suite.ok ? "merged" : "blocked"} pulse={live} />
          <span className="ad-said">{suite.ok ? "passing" : "failing"}</span>
        </>
      )}
      <b>{name}</b>
      {suite && <span className="tv-mono">{suite.commit.slice(0, 7)}</span>}
      <span>
        <b>{waiting}</b> to merge
      </span>
    </span>
  );
}

export function Telemetry({ run, model, live, facet, onFacet }) {
  const { pace } = run;
  const { counts, gates, stages, trunk } = model;
  return (
    <div className="ad-card ad-telemetry">
      <div className="ad-figures">
        {pace && <Slots agents={pace.agents} />}
        {gates.measured > 0 && <Gates {...gates} live={live} />}
        <Trunk {...trunk} waiting={stages.find(({ name }) => name === "To merge").items.length} live={live} />
        {pace && (
          <span className="ad-figure">
            <span>
              <b>{pace.merged.perHour}</b> merged/h
            </span>
            <span>
              for <b>{pace.merged.hours} h</b>
            </span>
          </span>
        )}
      </div>
      <div className="ad-facets" role="group" aria-label="Filter items by state">
        {["working", "waiting", "needs-user", "blocked", "merged"]
          .filter((tone) => counts[tone] > 0 || tone === facet)
          .map((tone) => (
            <button key={tone} type="button" aria-pressed={facet === tone} onClick={() => onFacet(facet === tone ? "" : tone)}>
              <Mark tone={tone} />
              {TONE_NAMES[tone]}
              <b>{counts[tone]}</b>
            </button>
          ))}
      </div>
    </div>
  );
}

/** The answer to the question of one item. `answering`: whether the run takes one now. The draft is kept by the panel, so it outlives both. */
export function AnswerForm({ item, answering, draft, onDraft, onAnswer, busy }) {
  if (answering !== "live")
    return <span className="tv-meta">{answering === "resume" ? "This run has stopped. Resume it to answer." : "This run has ended and takes no answer."}</span>;
  const text = draft.trim();
  return (
    <form
      className="ad-answer"
      onSubmit={(event) => {
        event.preventDefault();
        if (text) onAnswer(item, text);
      }}
    >
      <Field aria-label={`Decision for ${item.slug}: ${askedOf(item)}`} placeholder="Decision…" value={draft} onChange={(event) => onDraft(item.slug, event.target.value)} />
      <button type="submit" className="tv-primary" aria-label={`Send the decision for ${item.slug}`} disabled={busy || !text}>
        Send
      </button>
    </form>
  );
}
export const askedOf = (item) => item.note || "The run asks for a decision and gave no reason. The logs may say more.";

function Answered({ slug, text, onDismiss }) {
  const dismiss = useRef(null);
  // The form that had the focus is gone.
  useEffect(() => dismiss.current.querySelector("button").focus(), []);
  return (
    <section ref={dismiss} className="ad-notice" data-tone="success" aria-label="Answer sent">
      <Mark tone="merged" />
      <b className="tv-mono">{slug}</b>
      <p>Answer sent, it goes on: “{text}”</p>
      <IconButton icon="close" label="Dismiss" onClick={onDismiss} />
    </section>
  );
}

/** Only what is real stands here: a target branch that fails, questions, and the answer that was just sent. */
export function Notices({ trunk, questions, answered, onDismiss, onItem, onQuestions, drafts, ...answer }) {
  return (
    <>
      {trunk.suite?.ok === false && (
        <section className="ad-notice" data-tone="danger" aria-label="Trunk red">
          <Mark tone="blocked" />
          <b className="tv-mono">{trunk.suite.commit.slice(0, 7)}</b>
          <p>
            The complete suites failed on {trunk.name} at {stamp(trunk.suite.at)}.
          </p>
        </section>
      )}
      {questions.slice(0, MOST_QUESTIONS).map((item) => (
        <section key={item.slug} className="ad-notice" data-tone="warning" aria-label="Question for you">
          <Mark tone="needs-user" />
          <button type="button" className="tv-mono" onClick={() => onItem(item.slug)}>
            {item.slug}
          </button>
          <p>{askedOf(item)}</p>
          <AnswerForm item={item} draft={drafts[item.slug] ?? ""} {...answer} />
        </section>
      ))}
      {questions.length > MOST_QUESTIONS && (
        <section className="ad-notice" data-tone="warning" aria-label="More questions for you">
          <Mark tone="needs-user" />
          <button type="button" onClick={onQuestions}>
            {questions.length - MOST_QUESTIONS} more questions
          </button>
        </section>
      )}
      {answered && <Answered key={answered.slug + answered.since} {...answered} onDismiss={onDismiss} />}
    </>
  );
}

export function LiveBar({ latest, live, provider, total }) {
  return (
    <div className="ad-card ad-live">
      {latest && (
        <div>
          <Mark tone={latest.tone} pulse={live} />
          <span className="tv-mono">{stamp(latest.at)}</span>
          <b className="tv-mono">{latest.slug}</b>
          <span className="tv-clip">{latest.said}</span>
          {latest.value && <b data-tone="success">{latest.value}</b>}
        </div>
      )}
      <span>
        {provider} <b>{total}</b> items
      </span>
    </div>
  );
}
