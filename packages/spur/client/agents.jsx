// Five-role agent topology (left-to-right flow with rework loop) and per-role management sheet.
import { Select, TextArea } from "../../../scripts/plugin-viewers/parts.jsx";
import { useSize } from "../../../scripts/plugin-viewers/mission.jsx";

const { useEffect, useId, useRef, useState } = React;

const FALLBACK_ROLES = [
  { id: "census", name: "Census", mode: "Read-only", provider: "", effort: "medium", prompt: "", skills: [] },
  { id: "chief", name: "Chief", mode: "Read-only", provider: "", effort: "high", prompt: "", skills: [] },
  { id: "lead", name: "Area Lead", mode: "Read-only", provider: "", effort: "high", prompt: "", skills: [] },
  { id: "worker", name: "Worker", mode: "Worktree", provider: "", effort: "medium", prompt: "", skills: [] },
  { id: "reviewer", name: "Reviewer", mode: "Read-only", provider: "", effort: "high", prompt: "", skills: [] },
];

const POSITIONS = {
  census: { full: [13, 56], down: [32, 14] },
  chief: { full: [38, 22], down: [74, 38] },
  lead: { full: [38, 56], down: [32, 38] },
  worker: { full: [63, 56], down: [32, 62] },
  reviewer: { full: [87, 56], down: [32, 86] },
};

export const ROLE_RELATIONS = [
  { from: "census", to: "lead", label: "briefs", kind: "flow" },
  { from: "chief", to: "lead", label: "guidance", kind: "down" },
  { from: "lead", to: "worker", label: "scopes", kind: "flow" },
  { from: "worker", to: "reviewer", label: "review", kind: "flow" },
  { from: "reviewer", to: "worker", label: "send back", kind: "rework" },
  { from: "reviewer", to: "lead", label: "approve", kind: "approve" },
];

const EFFORTS = ["medium", "high", "xhigh"];

export function resolveRoles(list) {
  return Array.isArray(list) && list.length > 0 ? list : FALLBACK_ROLES;
}

function edgeGeometry(edge, a, b, down) {
  const nw = down ? 132 : 136;
  const nh = down ? 50 : 54;
  const hw = nw / 2;
  const hh = nh / 2;
  const gap = 5;
  if (!down) {
    if (edge.kind === "flow") {
      const x1 = a.x + hw + gap;
      const x2 = b.x - hw - gap - 4;
      return { d: `M${x1.toFixed(1)} ${a.y.toFixed(1)} L${x2.toFixed(1)} ${b.y.toFixed(1)}`, lx: (x1 + x2) / 2, ly: a.y - 10, anchor: "middle" };
    }
    if (edge.kind === "down") {
      const y1 = a.y + hh + gap;
      const y2 = b.y - hh - gap - 4;
      return { d: `M${a.x.toFixed(1)} ${y1.toFixed(1)} L${b.x.toFixed(1)} ${y2.toFixed(1)}`, lx: a.x + 12, ly: (y1 + y2) / 2 + 4, anchor: "start" };
    }
    if (edge.kind === "rework") {
      const y1 = a.y - hh - gap;
      const y2 = b.y - hh - gap - 4;
      const peak = y1 - 68;
      return {
        d: `M${a.x.toFixed(1)} ${y1.toFixed(1)} C${a.x.toFixed(1)} ${peak.toFixed(1)} ${b.x.toFixed(1)} ${peak.toFixed(1)} ${b.x.toFixed(1)} ${y2.toFixed(1)}`,
        lx: (a.x + b.x) / 2,
        ly: peak + 11,
        anchor: "middle",
      };
    }
    const y1 = a.y + hh + gap;
    const y2 = b.y + hh + gap + 4;
    const peak = y1 + 78;
    return {
      d: `M${a.x.toFixed(1)} ${y1.toFixed(1)} C${a.x.toFixed(1)} ${peak.toFixed(1)} ${b.x.toFixed(1)} ${peak.toFixed(1)} ${b.x.toFixed(1)} ${y2.toFixed(1)}`,
      lx: (a.x + b.x) / 2,
      ly: peak - 4,
      anchor: "middle",
    };
  }
  if (edge.kind === "flow") {
    const y1 = a.y + hh + gap;
    const y2 = b.y - hh - gap - 4;
    return { d: `M${a.x.toFixed(1)} ${y1.toFixed(1)} L${b.x.toFixed(1)} ${y2.toFixed(1)}`, lx: a.x - 12, ly: (y1 + y2) / 2 + 4, anchor: "end" };
  }
  if (edge.kind === "down") {
    const x1 = a.x - hw - gap;
    const x2 = b.x + hw + gap + 4;
    return { d: `M${x1.toFixed(1)} ${a.y.toFixed(1)} L${x2.toFixed(1)} ${b.y.toFixed(1)}`, lx: (x1 + x2) / 2, ly: a.y - 10, anchor: "middle" };
  }
  if (edge.kind === "rework") {
    const x1 = a.x + hw + gap;
    const x2 = b.x + hw + gap + 4;
    const peak = x1 + 64;
    return {
      d: `M${x1.toFixed(1)} ${a.y.toFixed(1)} C${peak.toFixed(1)} ${a.y.toFixed(1)} ${peak.toFixed(1)} ${b.y.toFixed(1)} ${x2.toFixed(1)} ${b.y.toFixed(1)}`,
      lx: peak - 4,
      ly: (a.y + b.y) / 2 + 4,
      anchor: "start",
    };
  }
  const x1 = a.x + hw + gap;
  const x2 = b.x + hw + gap + 4;
  const peak = x1 + 112;
  return {
    d: `M${x1.toFixed(1)} ${a.y.toFixed(1)} C${peak.toFixed(1)} ${a.y.toFixed(1)} ${peak.toFixed(1)} ${b.y.toFixed(1)} ${x2.toFixed(1)} ${b.y.toFixed(1)}`,
    lx: peak - 10,
    ly: (a.y + b.y) / 2 + 4,
    anchor: "start",
  };
}

export function AgentsGraph({ roles, defaultProvider, selected, onSelect }) {
  const [box, { width, height }] = useSize();
  const [hovered, setHovered] = useState("");
  const uid = useId().replaceAll(":", "");
  const down = width > 0 && width < 640;
  const stageW = Math.max(width, 320);
  const stageH = Math.max(height, down ? 480 : 380);
  const focus = hovered || selected;
  const connected = new Set(focus ? [focus] : []);
  if (focus) {
    for (const edge of ROLE_RELATIONS) {
      if (edge.from === focus || edge.to === focus) {
        connected.add(edge.from);
        connected.add(edge.to);
      }
    }
  }
  const posOf = (id) => {
    const [px, py] = POSITIONS[id][down ? "down" : "full"];
    return { x: (px / 100) * stageW, y: (py / 100) * stageH, px, py };
  };

  return (
    <section className="ad-card ad-agents-canvas" aria-label="Agent roles and relationships">
      <div ref={box} className="ad-agents-stage" data-down={down || undefined}>
        {width > 0 && (
          <>
            <svg className="ad-agents-svg" viewBox={`0 0 ${stageW} ${stageH}`} aria-hidden="true">
              <defs>
                <marker id={`${uid}-arr`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M1 1.5L8.5 5L1 8.5Z" className="ad-rel-arrow" />
                </marker>
                <marker id={`${uid}-lit`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                  <path d="M1 1.5L8.5 5L1 8.5Z" className="ad-rel-arrow-lit" />
                </marker>
              </defs>
              {ROLE_RELATIONS.map((edge) => {
                const geom = edgeGeometry(edge, posOf(edge.from), posOf(edge.to), down);
                const lit = Boolean(focus) && (edge.from === focus || edge.to === focus);
                const dim = Boolean(focus) && !lit;
                const loop = edge.kind === "rework";
                return (
                  <g key={`${edge.from}-${edge.to}`}>
                    <path
                      className="ad-rel-edge"
                      data-loop={loop || undefined}
                      data-lit={lit || undefined}
                      data-dim={dim || undefined}
                      d={geom.d}
                      markerEnd={`url(#${uid}-${lit ? "lit" : "arr"})`}
                    />
                    <text
                      className="ad-rel-label"
                      data-loop={loop || undefined}
                      data-lit={lit || undefined}
                      data-dim={dim || undefined}
                      x={geom.lx.toFixed(1)}
                      y={geom.ly.toFixed(1)}
                      textAnchor={geom.anchor}
                    >
                      {edge.label}
                    </text>
                  </g>
                );
              })}
            </svg>
            {roles.map((role) => {
              const { px, py } = posOf(role.id);
              const isSelected = selected === role.id;
              const isDim = Boolean(focus) && !connected.has(role.id);
              const engine = role.provider || defaultProvider || "default";
              return (
                <button
                  key={role.id}
                  type="button"
                  className="ad-role-node"
                  data-role={role.id}
                  data-selected={isSelected || undefined}
                  data-dim={isDim || undefined}
                  style={{ left: `${px}%`, top: `${py}%` }}
                  onPointerEnter={() => setHovered(role.id)}
                  onPointerLeave={() => setHovered("")}
                  onClick={() => onSelect(role.id)}
                >
                  <span className="ad-role-name">{role.name}</span>
                  <span className="ad-role-sub">
                    {engine} · {role.effort}
                  </span>
                </button>
              );
            })}
          </>
        )}
      </div>
    </section>
  );
}

export function RoleDetail({ role, roles, defaultProvider, providers, availableSkills, busy, onSave, onSelectRole }) {
  const [prompt, setPrompt] = useState(role.prompt ?? "");
  const [skillMenu, setSkillMenu] = useState(false);
  const [customSkill, setCustomSkill] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    setPrompt(role.prompt ?? "");
    setSkillMenu(false);
    setCustomSkill("");
    setSavedNotice(false);
  }, [role.id, role.prompt]);

  useEffect(() => {
    if (!skillMenu) return;
    const onDown = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setSkillMenu(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [skillMenu]);

  const commit = (patch) => {
    setSavedNotice(false);
    onSave(role.id, patch, () => setSavedNotice(true));
  };

  const unattached = availableSkills.filter((s) => !role.skills.includes(s.id));
  const incoming = ROLE_RELATIONS.filter((e) => e.to === role.id);
  const outgoing = ROLE_RELATIONS.filter((e) => e.from === role.id);
  const roleName = (id) => roles.find((r) => r.id === id)?.name ?? id;
  const skillDesc = (id) => availableSkills.find((s) => s.id === id)?.description ?? "";

  const addSkill = (id) => {
    const clean = id.trim();
    if (!clean || role.skills.includes(clean)) return;
    setSkillMenu(false);
    setCustomSkill("");
    commit({ skills: [...role.skills, clean] });
  };

  return (
    <>
      <section aria-label="Runtime and reasoning">
        <h3 className="tv-label">Runtime &amp; Reasoning</h3>
        <div className="ad-group">
          <div className="ad-row">
            <span>Provider</span>
            <Select
              aria-label="Role provider"
              className="ad-inline-select"
              value={role.provider}
              disabled={busy}
              onChange={(e) => commit({ provider: e.target.value })}
            >
              <option value="">Default ({defaultProvider || "run"})</option>
              {[...new Set([defaultProvider, ...providers].filter(Boolean))].map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </Select>
          </div>
          <div className="ad-row">
            <span>Effort</span>
            <div className="ad-effort-seg" role="group" aria-label="Effort">
              {EFFORTS.map((level) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={role.effort === level}
                  disabled={busy}
                  onClick={() => commit({ effort: level })}
                >
                  {level}
                </button>
              ))}
            </div>
          </div>
          <div className="ad-row">
            <span>Isolation</span>
            <b>{role.mode}</b>
          </div>
        </div>
      </section>

      <section aria-label="System prompt">
        <h3 className="tv-label">System Prompt</h3>
        <div className="ad-group ad-prompt-box">
          <TextArea
            aria-label="System prompt"
            className="ad-prompt-area"
            placeholder="Optional extra instructions appended to this role's prompt…"
            value={prompt}
            onChange={(e) => {
              setPrompt(e.target.value);
              setSavedNotice(false);
            }}
          />
          <div className="ad-prompt-foot">
            <span className="tv-meta">{prompt.length} chars</span>
            <div className="ad-prompt-actions">
              {savedNotice && <span className="ad-saved">Saved</span>}
              {role.customized && (
                <button type="button" className="ad-link" disabled={busy} onClick={() => commit({ reset: true })}>
                  Reset
                </button>
              )}
              <button
                type="button"
                className="tv-primary ad-save-btn"
                disabled={busy || prompt === (role.prompt ?? "")}
                onClick={() => commit({ prompt })}
              >
                Save Prompt
              </button>
            </div>
          </div>
        </div>
      </section>

      <section aria-label="Skills">
        <div className="ad-sec-head">
          <h3 className="tv-label">Skills ({role.skills.length})</h3>
          <div className="ad-menu-wrap" ref={menuRef}>
            <button type="button" className="ad-link" disabled={busy} onClick={() => setSkillMenu((v) => !v)}>
              + Add Skill
            </button>
            {skillMenu && (
              <div className="ad-popover ad-skill-popover tv-glass" role="menu" aria-label="Add skill">
                <form
                  className="ad-skill-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    addSkill(customSkill);
                  }}
                >
                  <input
                    type="text"
                    aria-label="Skill name"
                    placeholder="Skill name…"
                    value={customSkill}
                    onChange={(e) => setCustomSkill(e.target.value)}
                  />
                  <button type="submit" className="ad-link" disabled={!customSkill.trim()}>
                    Add
                  </button>
                </form>
                <div className="ad-skill-list">
                  {unattached.slice(0, 12).map((s) => (
                    <button key={s.id} type="button" role="menuitem" className="ad-popover-row ad-skill-opt" onClick={() => addSkill(s.id)}>
                      <b className="tv-mono">{s.id}</b>
                      {s.description && <span className="tv-meta tv-clip">{s.description}</span>}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="ad-group">
          {role.skills.length === 0 ? (
            <div className="ad-row tv-meta">No skills attached.</div>
          ) : (
            role.skills.map((sid) => (
              <div key={sid} className="ad-row ad-skill-row">
                <div className="ad-skill-info">
                  <b className="tv-mono">{sid}</b>
                  {skillDesc(sid) && <span className="tv-meta tv-clip">{skillDesc(sid)}</span>}
                </div>
                <button
                  type="button"
                  className="ad-skill-remove"
                  disabled={busy}
                  onClick={() => commit({ skills: role.skills.filter((one) => one !== sid) })}
                >
                  Remove
                </button>
              </div>
            ))
          )}
        </div>
      </section>

      <section aria-label="Relationships">
        <h3 className="tv-label">Relationships</h3>
        <div className="ad-group">
          {incoming.map((e) => (
            <button key={`in-${e.from}`} type="button" className="ad-row" onClick={() => onSelectRole(e.from)}>
              <span>← From</span>
              <b>{roleName(e.from)}</b>
              <span className="tv-meta">{e.label}</span>
            </button>
          ))}
          {outgoing.map((e) => (
            <button key={`out-${e.to}`} type="button" className="ad-row" onClick={() => onSelectRole(e.to)}>
              <span>→ To</span>
              <b>{roleName(e.to)}</b>
              <span className="tv-meta">{e.label}</span>
            </button>
          ))}
        </div>
      </section>
    </>
  );
}
