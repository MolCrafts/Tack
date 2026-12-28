// Thin Autodev domain adapter composing shared @tack/ui Mission-Control primitives
// + embeddable SuperagentReviewCard widget (zero duplicated visualization code).
import { Field, Icon, Pill, Reference, Steps, Table, insertInChat } from "../../../scripts/plugin-viewers/parts.jsx";
import {
  ActivityRiver,
  RailBack,
  RailCard,
  SwarmFlow,
  TriageRail,
} from "../../../scripts/plugin-viewers/mission.jsx";
import { SuperagentReviewCard } from "../../../scripts/plugin-viewers/review-card.jsx";
import { matchSuperagentTask } from "../../../scripts/plugin-viewers/superagent-task.ts";
import { duration } from "../../../scripts/plugin-viewers/format.ts";
import { speeds } from "./model.ts";
import { clock, span, startOf } from "./pace.jsx";

const { useMemo, useState } = React;

function AnswerForm({ slug, busy, onAnswer }) {
  const [text, setText] = useState("");
  function submit(e) {
    e.preventDefault();
    const trimmed = text.trim();
    if (!trimmed) return;
    onAnswer(slug, trimmed, () => setText(""));
  }
  return (
    <form className="ad-answer-form" onSubmit={submit}>
      <Field
        aria-label={`Answer for ${slug}`}
        placeholder={`Reply to unblock ${slug}…`}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" className="tv-primary" disabled={busy || !text.trim()}>
        Send
      </button>
    </form>
  );
}

export function AutodevFlow({ model, filterIds, selectedSlug, onSelect, superagentHandoffCount }) {
  const stages = useMemo(
    () =>
      model.stages.map((s) => ({
        ...s,
        compactSubtitle:
          s.items.length === 0
            ? "—"
            : s.blocked > 0 && s.working > 0
              ? `${s.working} · ${s.blocked}!`
              : String(s.items.length),
        items: s.items.map((item) => ({ ...item, id: item.slug })),
      })),
    [model.stages],
  );

  return (
    <SwarmFlow
      stages={stages}
      backArc={
        model.retryCount > 0
          ? {
              fromNames: ["Review", "Optimize"],
              toNames: ["Implement"],
              tone: "blocked",
              label: `${model.retryCount} repair / retry ←`,
            }
          : null
      }
      stageBadges={superagentHandoffCount > 0 ? { "To merge": `Superagent · ${superagentHandoffCount} PRs` } : null}
      filterIds={filterIds}
      selectedId={selectedSlug}
      onSelect={onSelect}
      renderHover={(item) => (
        <>
          <div className="mc-hover-top">
            <span className="tv-mono tv-strong tv-clip">{item.slug}</span>
            <span className="tv-meta mc-nowrap">{item.stage}</span>
          </div>
          <div className="tv-meta tv-clip">
            {item.waitPath ? `Locked on ${item.waitPath}` : item.note || item.statusLabel}
          </div>
          <span className="mc-hover-cta">Click dot to inspect ›</span>
        </>
      )}
    />
  );
}

export function AutodevRiver({ pace, live, openDetail }) {
  if (!pace || pace.slices.length === 0) return null;
  const { agents, merged, slices, sliceMin } = pace;
  return (
    <ActivityRiver
      label="Concurrency River"
      headline={live ? `${agents.now} of ${agents.places} busy` : `${agents.lastHour} avg of ${agents.places}`}
      subtitle={`${merged.total} merged in ${merged.hours} h (${merged.perHour}/hr) · ${agents.lastHour} avg last hour`}
      slices={slices.map((s) => ({ active: s.agents, done: s.merged }))}
      cap={agents.places}
      formatSlice={(s, idx) => ({
        headline: `${s.active} agents · ${s.done} merged`,
        subtitle: `from ${clock(pace, startOf(pace, idx))}, ${span(sliceMin)}`,
      })}
      startLabel={clock(pace, pace.from)}
      midLabel={`${span(sliceMin)} slices · ←/→ inspect · cap ${agents.places}`}
      endLabel={clock(pace, pace.to)}
      rightSlot={
        <button type="button" className="mc-river-link" onClick={openDetail}>
          Pace &amp; Queue Details
          <Icon name="chevron-right" size={12} />
        </button>
      }
    />
  );
}

/** Beside the stage only when there is something to do there: an item somebody opened, or one that waits for an answer. */
export function AutodevTriageRail({
  model,
  selectedItem,
  onSelect,
  onClearSelect,
  onAnswer,
  busy,
  inputActions,
  superagentTasks,
  onRefreshSuperagent,
}) {
  if (selectedItem) {
    const row = selectedItem.row;
    const matchedTask = matchSuperagentTask(superagentTasks, selectedItem.slug);
    return (
      <TriageRail ariaLabel={`Item ${selectedItem.slug}`}>
        <RailBack label="Close" onClick={onClearSelect} />

        <RailCard>
          <div className="mc-rail-head">
            <span className="tv-mono tv-strong">{selectedItem.slug}</span>
            <Pill status={selectedItem.tone === "merged" ? "merged" : selectedItem.tone === "blocked" ? "blocked" : selectedItem.tone === "working" ? "running" : "waiting"}>
              {selectedItem.stage}
            </Pill>
            {inputActions && <Reference onClick={() => insertInChat(inputActions, selectedItem.slug + " ")} />}
          </div>
          <div className="tv-meta">
            {[
              selectedItem.areaName !== "General" && selectedItem.areaName,
              row?.meta || `${selectedItem.attempt} attempt${selectedItem.attempt === 1 ? "" : "s"}`,
              selectedItem.waitPath && `Locked on ${selectedItem.waitPath}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {selectedItem.asks && <AnswerForm slug={selectedItem.slug} busy={busy} onAnswer={onAnswer} />}
        </RailCard>

        {row && row.item.speeds.length > 0 && (
          <RailCard label="Autodev · Speed Gates">
            <Table
              columns={["Backend", "Measured", "Required", "Gate"]}
              rows={speeds(row.item).map((s) => [
                s.backend,
                `${s.ratio.toFixed(2)}× ${s.than}`,
                s.target === undefined ? "—" : `≥ ${s.target}×`,
                s.met === undefined ? "—" : <Pill status={s.met ? "Met" : "Below target"} />,
              ])}
            />
          </RailCard>
        )}

        {/* Composable Superagent PR / Review Widget slotted right into Autodev when matched! */}
        {matchedTask && <SuperagentReviewCard task={matchedTask} onRefresh={onRefreshSuperagent} />}

        {row && (
          <RailCard>
            <Steps steps={row.trail} />
          </RailCard>
        )}

        <RailCard label="Needs & Note">
          <div>{selectedItem.note || selectedItem.waitReason || "No outstanding note."}</div>
          {row && Object.keys(row.item.needs).length > 0 && (
            <div className="tv-meta">
              {Object.entries(row.item.needs)
                .map(([name, value]) => `${name} ≥ ${value}×`)
                .join(" · ")}
            </div>
          )}
        </RailCard>
      </TriageRail>
    );
  }

  if (model.needsYou.length === 0) return null;
  return (
    <TriageRail ariaLabel="Items that need you">
      <RailCard label={`Needs You (${model.needsYou.length})`} meta="Action required" tone="warning">
        {model.needsYou.map((item) => (
          <div key={item.slug} className="ad-answer-item">
            <div className="mc-rail-head">
              <button type="button" className="tv-plain" style={{ padding: 0, minHeight: 22 }} onClick={() => onSelect(item.slug)}>
                <span className="tv-mono tv-strong">{item.slug}</span>
              </button>
              <span className="tv-meta">{item.waitSince ? duration(item.waitSince) : ""}</span>
            </div>
            {item.note && <div className="tv-meta">{item.note}</div>}
            {item.asks && <AnswerForm slug={item.slug} busy={busy} onAnswer={onAnswer} />}
          </div>
        ))}
      </RailCard>

    </TriageRail>
  );
}
