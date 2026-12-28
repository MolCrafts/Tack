// Thin Autodev domain adapter composing shared @tack/ui Mission-Control primitives
// + embeddable SuperagentReviewCard widget (zero duplicated visualization code).
import { Field, Icon, Pill, Reference, Steps, Table, insertInChat } from "../../../scripts/plugin-viewers/parts.jsx";
import {
  ActivityRiver,
  ClusterMatrix,
  MetricStrip,
  RailBack,
  RailCard,
  StreamTable,
  SwarmFlow,
  TickerList,
  TriageRail,
  ValveList,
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
      stageBadges={superagentHandoffCount > 0 ? { Merge: `Superagent · ${superagentHandoffCount} PRs` } : null}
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

export function AutodevMatrix({ areas, stages, backends, filterIds, onSelect }) {
  const columns = useMemo(() => stages.map((s) => s.name), [stages]);
  const rows = useMemo(
    () =>
      areas.map((area) => {
        const cells = new Map(columns.map((c) => [c, []]));
        for (const item of area.items) {
          cells.get(item.stage)?.push({
            id: item.slug,
            tone: item.tone,
            tooltip: `${item.slug} · ${item.statusLabel}`,
            raw: item,
          });
        }
        const matched = filterIds ? area.items.filter((i) => filterIds.has(i.slug)).length : 0;
        return {
          id: area.id,
          badge: area.id.slice(0, 3),
          title: area.name,
          subtitle: `${area.items.length} item${area.items.length === 1 ? "" : "s"}${filterIds && matched > 0 ? ` · ${matched} matched` : ""}`,
          cells,
        };
      }),
    [areas, columns, filterIds],
  );

  const parityItems = useMemo(
    () =>
      backends.map((b) => {
        const pct = b.total > 0 ? Math.round((100 * b.met) / b.total) : null;
        return {
          key: b.name,
          label: `${b.name.toUpperCase()} GATE`,
          value: pct !== null ? `${pct}% passing` : b.where,
          sub: b.total > 0 ? `${b.met} of ${b.total} measured · ${b.where}` : `Backend ${b.where}`,
          tone: b.where === "build-only" ? "neutral" : pct === null ? "neutral" : pct >= 80 ? "success" : "accent",
        };
      }),
    [backends],
  );

  return (
    <>
      <ClusterMatrix
        rowHeader="Area"
        columns={columns}
        rows={rows}
        filterIds={filterIds}
        onSelect={onSelect}
        renderTip={(cell) => (
          <>
            <span className="tv-mono tv-strong">{cell.raw.slug}</span> · {cell.raw.stage} ·{" "}
            {cell.raw.waitPath ? `Locked on ${cell.raw.waitPath}` : cell.raw.statusLabel}
          </>
        )}
      />
      <MetricStrip items={parityItems} />
    </>
  );
}

export function AutodevStream({ items, filterIds, onSelect }) {
  const rows = useMemo(() => items.map((i) => ({ ...i, id: i.slug })), [items]);
  return (
    <StreamTable
      items={rows}
      columns={["Item", "Area", "Stage", "Status", "Calls", "Best Speed"]}
      searchLabel="Filter items"
      searchPlaceholder="Search slug, area, stage, or lock file…"
      filterIds={filterIds}
      matchesQuery={(item, q) =>
        item.slug.toLowerCase().includes(q) ||
        item.areaName.toLowerCase().includes(q) ||
        item.stage.toLowerCase().includes(q) ||
        (item.waitPath ?? "").toLowerCase().includes(q) ||
        item.statusLabel.toLowerCase().includes(q)
      }
      onSelect={onSelect}
      renderRow={(item) => (
        <>
          <td>
            <span className="tv-mono tv-strong">{item.slug}</span>
            {item.waitPath && <div className="tv-meta">{item.waitPath}</div>}
          </td>
          <td className="tv-meta">{item.areaName}</td>
          <td>{item.stage}</td>
          <td>
            <Pill status={item.tone === "landed" ? "landed" : item.tone === "blocked" ? "blocked" : item.tone === "working" ? "running" : "waiting"}>
              {item.statusLabel}
            </Pill>
          </td>
          <td className="tv-mono">{item.calls || "—"}</td>
          <td className="tv-mono">{item.bestSpeed !== undefined ? `${item.bestSpeed.toFixed(2)}×` : "—"}</td>
        </>
      )}
    />
  );
}

export function AutodevTriageRail({
  model,
  live,
  activeValveId,
  onToggleValve,
  selectedItem,
  onSelect,
  onClearSelect,
  onAnswer,
  busy,
  inputActions,
  onOpenPace,
  superagentTasks,
  onRefreshSuperagent,
}) {
  if (selectedItem) {
    const row = selectedItem.row;
    const matchedTask = matchSuperagentTask(superagentTasks, selectedItem.slug);
    return (
      <TriageRail ariaLabel={`Item ${selectedItem.slug}`}>
        <RailBack label="Back to Bottlenecks & Queue" onClick={onClearSelect} />

        <RailCard>
          <div className="mc-rail-head">
            <span className="tv-mono tv-strong">{selectedItem.slug}</span>
            <Pill status={selectedItem.tone === "landed" ? "landed" : selectedItem.tone === "blocked" ? "blocked" : selectedItem.tone === "working" ? "running" : "waiting"}>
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

  return (
    <TriageRail ariaLabel="Triage and bottleneck valves">
      {model.needsYou.length > 0 && (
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
      )}

      <ValveList
        label="Bottleneck Valves"
        hint="Click to filter"
        valves={model.valves}
        activeId={activeValveId}
        onToggle={onToggleValve}
        emptyText={live ? "No active bottlenecks." : "Run ended with no queued waits."}
        footer={
          <button type="button" className="mc-river-link" style={{ alignSelf: "flex-start", paddingLeft: 0 }} onClick={onOpenPace}>
            Full Queue &amp; Slice Table
            <Icon name="chevron-right" size={12} />
          </button>
        }
      />

      <TickerList
        label={`Recently Landed (${model.counts.landed})`}
        items={model.recentlyLanded.map((i) => ({
          id: i.slug,
          title: i.slug,
          badge: i.bestSpeed !== undefined ? <span className="ad-speed-ok">{i.bestSpeed.toFixed(2)}×</span> : null,
        }))}
        onSelect={onSelect}
      />
    </TriageRail>
  );
}
