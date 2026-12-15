/* Research canvas (Figma: Tack / Design / "Research — overview", "zooming", "zoomed into sweep-03"): one canvas with semantic zoom,
   in the session's right sidebar beside the chat. The knowledge graph is the overview; clicking a node moves only the camera and the
   node unfolds in place into a card (a run's tasks, a document's opening); the card's expand button grows it into the full view.
   DSH supplies React through its browser module table: no second React root, no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/research",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useLayoutEffect, useMemo, useRef, useState } = React;
    /* Plugin chat */
    const ENDPOINT = "api/tack/research";
    const TAB_ID = "@tack/research";
    const CHAT_SLOT = "tack.research.chat";
    // Full screen is a main panel: the whole frame right of the session list, the session's chat at its foot.
    const PANEL = "tack-research";
    const PANEL_SLOT = "tack.research.panel";
    const PANEL_CHAT_SLOT = "tack.research.panel.chat";
    const POLL_MS = 10000;
    const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
    // Canvas geometry, in world units at 100%.
    const NODE_W = 208, DOC_H = 58, RUN_H = 68, GAP_X = 28, STEP_Y = 122, BLOCK_GAP = 96;
    const CARD_K = 1.6, FULL_K = 2.4, UNFOLD_K = 1.5, MIN_K = 0.25, MAX_K = 3, EASE_MS = 320;
    // Where a document's class sits top to bottom: what is asked, what is planned, what ran, what was found, what is reported.
    const RANK = { Goal: 0, Literature: 0, Roadmap: 0, Hypothesis: 1, Plan: 1, Decision: 1, Todo: 1, Milestone: 1, run: 2, Observation: 3, Finding: 3, Note: 3, Report: 4, Manuscript: 5 };
    // Within a rank too wide for the stage, classes keep together in this order when the rank wraps.
    const CLASS_ORDER = ["Goal", "Literature", "Roadmap", "Plan", "Hypothesis", "Todo", "Milestone", "Decision", "run", "Observation", "Finding", "Note", "Report", "Manuscript"];
    const CLASS_TONE = { Plan: "violet", Roadmap: "violet", Todo: "violet", Milestone: "violet", Finding: "green", Observation: "green", Report: "amber", Manuscript: "amber", Goal: "blue", Hypothesis: "blue", Decision: "blue" };

    const CSS = `
.trs { --trs-bg:var(--tack-paper,#fff); --trs-surface:var(--tack-paper,#fff); --trs-soft:var(--tack-canvas,#f5f8fc); --trs-line:var(--tack-edge,#dbe2ed); --trs-ink:var(--tack-ink,#172137); --trs-muted:var(--tack-muted,#52627c); --trs-faint:var(--tack-muted,#52627c); --trs-text2:var(--tack-muted,#52627c);
  --trs-blue:var(--tack-accent,#2959cc); --trs-green:var(--tack-success,#087956); --trs-amber:var(--tack-warning,#8a530b); --trs-red:var(--tack-danger,#b22640); --trs-violet:#6b4fd8; --trs-track:var(--tack-edge,#dbe2ed); --trs-dots:var(--tack-dot,#d1dbe9); --trs-wire:var(--tack-wire,#a5b8d0);
  --trs-mono:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace; --trs-ease:cubic-bezier(.2,.7,.2,1);
  display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; width:100%; height:100%; overflow:hidden; container-type:inline-size;
  padding-top:var(--dsh-frame-top-clearance,0px); background:var(--trs-bg); color:var(--trs-ink); font:13px/1.5 var(--dsw-font-family,system-ui,sans-serif); }
.trs * { box-sizing:border-box; }
.trs h2,.trs h3,.trs p { margin:0; }
.trs button { font:inherit; color:inherit; cursor:pointer; }
.trs :focus-visible { outline:2px solid var(--trs-blue); outline-offset:2px; }
.trs-mono { font-family:var(--trs-mono); font-size:11.5px; }
.trs-row { display:flex; align-items:center; gap:8px; min-width:0; }
.trs-grow { flex:1; min-width:0; }
.trs-clip { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.trs .is-done { --tone:var(--trs-green); } .trs .is-run { --tone:var(--trs-blue); } .trs .is-wait { --tone:var(--trs-muted); } .trs .is-bad { --tone:var(--trs-red); } .trs .is-hold { --tone:var(--trs-amber); }
.tone-violet { --tone:var(--trs-violet); } .tone-green { --tone:var(--trs-green); } .tone-amber { --tone:var(--trs-amber); } .tone-blue { --tone:var(--trs-blue); } .tone-muted { --tone:var(--trs-muted); }
.trs-badge { display:inline-flex; align-items:center; gap:5px; flex:none; font-size:11.5px; font-weight:500; color:var(--tone); white-space:nowrap; }
.trs-badge i { width:6px; height:6px; border-radius:50%; background:currentColor; }
.trs-badge.is-run i { animation:trs-pulse 1.6s ease-in-out infinite; }
.trs-pill { display:inline-flex; align-items:center; gap:5px; padding:2px 9px 2px 7px; border:0; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap; color:var(--tone); background:color-mix(in srgb, var(--tone) 9%, transparent); }
.trs-pill i { width:6px; height:6px; border-radius:50%; background:currentColor; }
.trs-pill.is-run i { animation:trs-pulse 1.6s ease-in-out infinite; }
@keyframes trs-pulse { 50% { opacity:.35; } }
.trs-head { flex:none; display:flex; align-items:center; gap:10px; min-height:52px; padding:8px 12px 8px 20px; border-bottom:1px solid var(--trs-line); background:var(--trs-surface); }
.trs-crumbs { display:flex; align-items:center; gap:6px; min-width:0; color:var(--trs-text2); }
.trs-crumbs b { color:var(--trs-ink); font-weight:600; }
.trs-crumbs span[aria-hidden] { color:var(--trs-faint); }
.trs-crumbs button { border:0; background:none; padding:0; color:var(--trs-blue); }
.trs-crumbs button:hover { text-decoration:underline; }
.trs-meta { color:var(--trs-muted); font-size:12px; white-space:nowrap; }
.trs-icon { display:inline-grid; place-items:center; flex:none; width:30px; height:30px; border:0; border-radius:7px; background:transparent; color:var(--trs-text2); }
.trs-icon:hover { background:var(--trs-soft); color:var(--trs-ink); }
.trs-banner { flex:none; padding:8px 20px; font-size:12px; border-bottom:1px solid var(--trs-line); background:var(--trs-soft); color:var(--trs-red); }
.trs-body { position:relative; flex:1; min-height:0; }
.trs-stage { position:absolute; inset:0; overflow:hidden; touch-action:none; cursor:grab; background:var(--trs-soft); background-image:radial-gradient(var(--trs-dots) 1px, transparent 1.2px); }
.trs-stage.is-panning { cursor:grabbing; }
.trs-stage.is-anim { transition:background-size ${EASE_MS}ms var(--trs-ease), background-position ${EASE_MS}ms var(--trs-ease); }
/* will-change only while the camera eases: a layer promoted at rest keeps the bitmap it was rastered at, so text blurs when zoomed in. */
.trs-world { position:absolute; left:0; top:0; transform-origin:0 0; }
.trs-world.is-anim { will-change:transform; transition:transform ${EASE_MS}ms var(--trs-ease); }
.trs-world svg { position:absolute; left:0; top:0; overflow:visible; pointer-events:none; }
.trs-world path { fill:none; stroke:var(--trs-wire); stroke-width:1.3; }
.trs-world path.is-contradicts { stroke:var(--trs-red); stroke-dasharray:4 3; }
.trs-world text { font:10px var(--trs-mono); fill:var(--trs-red); }
.trs-node { position:absolute; display:grid; align-content:start; gap:5px; width:${NODE_W}px; padding:9px 11px; text-align:left; border:1px solid var(--trs-line); border-radius:9px; background:var(--trs-surface); box-shadow:0 1px 3px #0f172a10; transition:opacity ${EASE_MS}ms var(--trs-ease), border-color .15s; cursor:zoom-in; }
.trs-node:hover { border-color:var(--trs-faint); }
.trs-node.is-mine { border-color:var(--trs-blue); box-shadow:0 0 0 1px var(--trs-blue), 0 4px 12px #0f172a1a; }
.trs-node b { font-weight:600; font-size:12.5px; line-height:17px; }
.trs-node small { color:var(--trs-muted); font-size:11.5px; line-height:15px; }
.trs-node small.trs-mono { font-size:10.5px; }
.trs-node[data-hint]:hover::after { content:attr(data-hint); position:absolute; left:50%; bottom:calc(100% + 8px); transform:translateX(-50%); padding:4px 9px; border-radius:6px; font-size:11.5px; font-weight:500; white-space:nowrap; color:#fff; background:#0f1115; pointer-events:none; }
.trs-world.is-zoomed .trs-node { opacity:.64; }
.trs-world.is-zoomed .trs-node::after { display:none; }
.trs-strip { display:flex; gap:3px; height:4px; }
.trs-strip i { flex:1; border-radius:2px; background:var(--tone,var(--trs-track)); }
.trs-strip i.is-wait { background:var(--trs-track); }
.trs-strip.is-empty i { background:var(--trs-track); }
.trs-panel { position:absolute; z-index:2; display:flex; flex-direction:column; min-height:0; overflow:hidden; border:1px solid var(--trs-blue); border-radius:14px; background:var(--trs-surface); box-shadow:0 12px 30px #20376020,0 2px 6px #20376016; container-type:inline-size; cursor:auto;
  transition:left ${EASE_MS}ms var(--trs-ease), top ${EASE_MS}ms var(--trs-ease), width ${EASE_MS}ms var(--trs-ease), height ${EASE_MS}ms var(--trs-ease); }
.trs-panel > * { opacity:0; transition:opacity 160ms ease-out; }
.trs-panel.is-open > * { opacity:1; transition-delay:${Math.round(EASE_MS * 0.45)}ms; }
.trs-panel-head { flex:none; display:grid; gap:6px; padding:14px 18px 12px; border-bottom:1px solid var(--trs-line); background:var(--tack-selection,#e8efff); }
.trs-panel-head h2 { font-size:17px; font-weight:600; letter-spacing:-.01em; }
.trs-panel-head p { color:var(--trs-text2); font-size:12px; }
.trs-panel-head .trs-strip { height:5px; margin-top:4px; }
.trs-card-head { padding:12px 14px 10px; gap:4px; }
.trs-card-head h2 { font-size:15px; }
.trs-card-head .trs-icon { width:26px; height:26px; margin:-4px -6px -4px 0; }
.trs-card-body { padding:10px 14px 14px; gap:10px; }
.trs-mini { list-style:none; margin:0; padding:0; display:grid; gap:1px; }
.trs-mini li { display:flex; align-items:center; gap:8px; min-width:0; padding:3px 0; font-size:12.5px; }
.trs-excerpt { font-size:12.5px; line-height:1.6; }
.trs-excerpt h2 { font-size:14px; margin:0 0 6px; } .trs-excerpt h3 { font-size:13px; margin:8px 0 4px; } .trs-excerpt p { margin:0 0 6px; }
.trs-panel-body { flex:1; min-height:0; overflow:auto; padding:14px 18px 18px; display:grid; gap:16px; align-content:start; }
.trs-cols { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:20px; align-items:start; }
@container (max-width: 560px) { .trs-cols { grid-template-columns:minmax(0,1fr); } }
.trs-steps { list-style:none; margin:0; padding:0; display:grid; gap:12px; }
.trs-step { position:relative; display:grid; gap:4px; width:100%; padding:8px 11px; text-align:left; border:1px solid var(--trs-line); border-radius:8px; background:var(--trs-surface); }
.trs-step:hover { border-color:var(--trs-faint); }
.trs-step[aria-pressed="true"] { border-color:var(--trs-blue); box-shadow:0 0 0 1px var(--trs-blue); }
.trs-steps li + li::before { content:""; position:absolute; margin:-12px 0 0 50%; width:1px; height:12px; background:var(--trs-wire); }
.trs-steps li { position:relative; }
.trs-step b { font-weight:600; font-size:12.5px; }
.trs-step small { color:var(--trs-muted); font-size:11.5px; overflow-wrap:anywhere; }
.trs-step .trs-bar { height:3px; border-radius:3px; background:var(--trs-track); overflow:hidden; }
.trs-step .trs-bar i { display:block; height:100%; background:var(--tone); }
.trs-step .trs-bar.is-moving i { width:32%; animation:trs-slide 1.4s ease-in-out infinite; }
@keyframes trs-slide { from { transform:translateX(-100%); } to { transform:translateX(320%); } }
.trs-label { display:flex; gap:6px; margin:0 0 6px; font-size:10.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--trs-muted); }
.trs-label span { color:var(--trs-faint); font-weight:500; }
.trs-side { display:grid; gap:16px; min-width:0; }
.trs-kv { display:grid; grid-template-columns:auto minmax(0,1fr); gap:3px 12px; margin:0; font-size:12px; }
.trs-kv dt { font-family:var(--trs-mono); font-size:11.5px; color:var(--trs-text2); }
.trs-kv dd { margin:0; font-family:var(--trs-mono); font-size:11.5px; overflow-wrap:anywhere; }
.trs-links { list-style:none; margin:0; padding:0; display:grid; gap:2px; }
.trs-links button { display:flex; align-items:center; gap:8px; width:100%; padding:4px 6px; border:0; border-radius:6px; background:none; text-align:left; }
.trs-links button:hover { background:var(--trs-soft); }
.trs-chips { display:flex; flex-wrap:wrap; gap:6px; }
.trs-chips button { padding:3px 10px; border:1px solid var(--trs-line); border-radius:6px; background:var(--trs-surface); font:11.5px var(--trs-mono); }
.trs-chips button[aria-pressed="true"] { color:var(--trs-blue); border-color:var(--trs-blue); background:color-mix(in srgb, var(--trs-blue) 7%, transparent); }
.trs-log { border:1px solid var(--trs-line); border-radius:9px; background:var(--trs-soft); }
.trs-log header { display:flex; align-items:center; gap:8px; padding:8px 12px 0; }
.trs-log pre { margin:0; padding:8px 12px 12px; max-height:220px; overflow:auto; font:11.5px/1.65 var(--trs-mono); white-space:pre-wrap; overflow-wrap:anywhere; }
.trs-log mark { background:none; color:var(--trs-red); }
.trs-attempts { display:flex; flex-wrap:wrap; gap:6px; }
.trs-doc { font-size:13.5px; line-height:1.7; overflow-wrap:anywhere; }
.trs-doc h2 { font-size:18px; margin:4px 0 10px; } .trs-doc h3 { font-size:14px; margin:14px 0 6px; } .trs-doc p { margin:0 0 10px; }
.trs-doc pre { padding:10px 12px; font:11.5px/1.6 var(--trs-mono); white-space:pre-wrap; background:var(--trs-soft); border-radius:8px; }
.trs-doc code { font:12px var(--trs-mono); }
.trs-doc table { border-collapse:collapse; width:100%; font-size:12.5px; margin:0 0 12px; }
.trs-doc th,.trs-doc td { text-align:left; padding:5px 7px; border-bottom:1px solid var(--trs-line); }
.trs-doc button { border:0; padding:0; background:none; color:var(--trs-blue); }
.trs-empty { position:absolute; inset:0; display:grid; place-items:center; padding:24px; text-align:center; color:var(--trs-muted); }
.trs-minimap { position:absolute; z-index:3; left:12px; bottom:12px; width:104px; height:68px; padding:0; border:1px solid var(--trs-line); border-radius:8px; background:var(--trs-surface); box-shadow:0 2px 8px #0f172a14; cursor:zoom-out; }
.trs-minimap rect.is-node { fill:var(--trs-track); }
.trs-minimap rect.is-live { fill:var(--trs-blue); }
.trs-minimap rect.is-view { fill:color-mix(in srgb, var(--trs-blue) 8%, transparent); stroke:var(--trs-blue); stroke-width:1.2; vector-effect:non-scaling-stroke; }
.trs-zoom { position:absolute; z-index:3; right:12px; bottom:12px; display:flex; align-items:center; border:1px solid var(--trs-line); border-radius:8px; background:var(--trs-surface); box-shadow:0 2px 8px #0f172a14; }
.trs-zoom button { width:30px; height:28px; border:0; background:none; color:var(--trs-text2); }
.trs-zoom button:hover { color:var(--trs-ink); }
.trs-zoom output { min-width:44px; text-align:center; font:11px var(--trs-mono); color:var(--trs-text2); }
@container (max-width:520px) {
  .trs-head { padding-inline:8px; gap:5px; }
  .trs-head > .trs-meta { display:none; }
  .trs-head > .trs-pill { display:block; min-width:0; max-width:32%; overflow:hidden; text-overflow:ellipsis; }
  .trs-head > .trs-pill i { display:inline-block; margin-inline-end:4px; }
}
@media (prefers-reduced-motion: reduce) { .trs *, .trs-stage, .trs-world, .trs-panel { transition:none !important; animation:none !important; } }
`;

    const GLYPHS = {
      back: "M15 6l-6 6 6 6", refresh: "M20 11a8 8 0 1 0-2 6M20 4v7h-7", minus: "M6 12h12", plus: "M6 12h12M12 6v12",
      fit: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5", doc: "M7 3h7l4 4v14H7zM14 3v4h4",
      full: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5M9 9h6v6H9z", aside: "M3 4h18v16H3zM14 4v16",
      expand: "M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7", shrink: "M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6",
    };
    function glyph(name, size = 16) {
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d: GLYPHS[name] }));
    }
    function iconButton(name, label, onClick) {
      return h("button", { type: "button", className: "trs-icon", title: label, "aria-label": label, onClick }, glyph(name));
    }

    // ── Data ──────────────────────────────────────────────────────────────
    async function read(url, signal) {
      const response = await fetch(url, { credentials: "same-origin", cache: "no-store", signal });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Research service returned ${response.status}`);
      return data;
    }
    function useJson(url, revision) {
      const [state, set] = useState({});
      useEffect(() => {
        if (!url) return undefined;
        const controller = new AbortController();
        read(url, controller.signal).then(
          (data) => { if (!controller.signal.aborted) set({ url, data }); },
          (error) => { if (!controller.signal.aborted) set({ url, error: error.message }); },
        );
        return () => controller.abort();
      }, [url, revision]);
      return state.url === url ? state : {};
    }
    const query = (params) => `${ENDPOINT}?${new URLSearchParams(params)}`;

    /** Each attempt's tone: done, running, waiting, failed or stopped. */
    function tone(status) {
      if (status === "succeeded" || status === "completed") return "is-done";
      if (status === "running" || status === "finalizing" || status === "queued") return "is-run";
      if (status === "failed" || status === "interrupted") return "is-bad";
      if (status === "cancelled" || status === "skipped") return "is-hold";
      return "is-wait";
    }
    const label = (status) => status ? status[0].toUpperCase() + status.slice(1) : "Unknown";
    function badge(status) {
      return h("span", { className: `trs-badge ${tone(status)}` }, h("i"), label(status));
    }
    function age(at) {
      const ms = Date.now() - Date.parse(at ?? "");
      if (!Number.isFinite(ms)) return "";
      const m = Math.round(ms / 60000);
      return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
    }
    function span(from, to) {
      const ms = Date.parse(to ?? "") - Date.parse(from ?? "");
      if (!Number.isFinite(ms) || ms < 0) return "";
      const s = Math.round(ms / 1000);
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
    }
    const taskName = (task) => task.label || task.task_id || task.id || task.name || "task";
    const tasksOf = (journal) => journal?.workflow?.task_configs ?? [];

    /** The run a molab ref names, if it names one: `molab:experiment/<e>/run/<r>[/execution/<x>]`. */
    const runOfRef = (ref) => ref.match(/^molab:experiment\/[^/]+\/run\/([^/]+)/)?.[1];

    /**
     * The canvas graph: every document, every run a document cites, and every
     * run the session started or that is still going. A run node is the run's
     * latest attempt; its other attempts open inside it.
     */
    function buildGraph(notes, edges, executions, mine) {
      const byRun = new Map();
      for (const row of executions) byRun.set(row.run, [...(byRun.get(row.run) ?? []), row]);
      const runId = (run) => `run:${run}`;
      const docs = new Set(notes.map((n) => n.relPath));
      const links = [];
      const cited = new Set();
      for (const e of edges) {
        if (!docs.has(e.source) || e.source === e.target) continue;
        if (e.kind === "document" && docs.has(e.target)) links.push({ from: e.source, to: e.target, role: e.role });
        const run = e.kind === "ref" ? runOfRef(e.target) : undefined;
        if (run !== undefined && byRun.has(run)) {
          cited.add(run);
          links.push({ from: e.source, to: runId(run), role: e.role });
        }
      }
      const nodes = notes.map((n) => ({ id: n.relPath, kind: "doc", rank: RANK[n.cls] ?? 3, name: n.name, detail: n.title || n.relPath, cls: n.cls || "Note", status: n.status, note: n }));
      for (const [run, rows] of byRun) {
        const attempts = rows.toSorted((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")));
        const live = attempts.some((a) => !TERMINAL.has(a.status));
        if (!cited.has(run) && !live && !mine.has(run)) continue;
        const latest = attempts[0];
        nodes.push({ id: runId(run), kind: "run", rank: RANK.run, name: latest.runName || run, detail: latest.experimentName || latest.experiment, status: latest.status, attempts, latest, mine: mine.has(run) });
      }
      const seen = new Set();
      const unique = links.filter((l) => { const key = [l.from, l.to].sort().join("\n") + l.role; return seen.has(key) ? false : (seen.add(key), true); });
      return { nodes, links: unique };
    }

    /**
     * Layered layout for a stage of `size`: the number of columns a rank may take before it wraps is
     * the one that lets the overview fit at the largest scale, so a wide rank never shrinks the whole graph.
     */
    function layout(nodes, links, size) {
      const widest = Math.max(1, ...Object.values(Object.groupBy(nodes, (n) => n.rank)).map((group) => group.length));
      let best = null;
      for (let cols = Math.min(3, widest); cols <= widest; cols++) {
        const placed = arrange(nodes, links, cols);
        const k = fitCamera(placed, size).k;
        // On a tie (both fit at 100%) the wider layout wins: fewer wrapped rows.
        if (!best || k >= best.k - 1e-9) best = { k, placed };
      }
      return best.placed;
    }

    /** Top to bottom by rank, at most `cols` nodes a row; each connected part is its own block, single nodes share a last block. */
    function arrange(nodes, links, cols) {
      const adjacent = new Map(nodes.map((n) => [n.id, new Set()]));
      for (const l of links) { adjacent.get(l.from)?.add(l.to); adjacent.get(l.to)?.add(l.from); }
      const parts = [];
      const seen = new Set();
      for (const n of nodes) {
        if (seen.has(n.id)) continue;
        const ids = [];
        const stack = [n.id];
        seen.add(n.id);
        while (stack.length > 0) {
          const id = stack.pop();
          ids.push(id);
          for (const next of adjacent.get(id)) if (!seen.has(next)) { seen.add(next); stack.push(next); }
        }
        parts.push(ids);
      }
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const lively = (ids) => ids.some((id) => byId.get(id).kind === "run" && !TERMINAL.has(byId.get(id).status));
      const blocks = parts.filter((p) => p.length > 1).sort((a, b) => Number(lively(b)) - Number(lively(a)) || b.length - a.length);
      const loose = parts.filter((p) => p.length === 1).flat().sort((a, b) => byId.get(a).rank - byId.get(b).rank);
      const placed = new Map();
      let top = 0;
      let width = 0;
      for (const ids of blocks) {
        const ranks = [...new Set(ids.map((id) => byId.get(id).rank))].sort((a, b) => a - b);
        let rows = ranks.map((r) => ids.filter((id) => byId.get(id).rank === r).sort((a, b) => byId.get(a).name.localeCompare(byId.get(b).name)));
        // Barycentres, down then up: each node sits under the nodes it links to; unlinked ones keep their place.
        const sweep = (i, reference) => {
          const index = new Map(reference.map((id, k) => [id, k]));
          const centre = (id, k) => {
            const near = [...adjacent.get(id)].filter((m) => index.has(m)).map((m) => index.get(m));
            return near.length === 0 ? k : near.reduce((sum, at) => sum + at, 0) / near.length;
          };
          rows[i] = rows[i].map((id, k) => [id, centre(id, k), k]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map(([id]) => id);
        };
        for (let i = 1; i < rows.length; i++) sweep(i, rows[i - 1]);
        for (let i = rows.length - 2; i >= 0; i--) sweep(i, rows[i + 1]);
        rows = rows.flatMap((row) => wrap(row, cols, byId));
        const blockWidth = Math.max(...rows.map((r) => r.length * NODE_W + (r.length - 1) * GAP_X));
        rows.forEach((row, i) => {
          const rowWidth = row.length * NODE_W + (row.length - 1) * GAP_X;
          row.forEach((id, k) => placed.set(id, { x: (blockWidth - rowWidth) / 2 + k * (NODE_W + GAP_X), y: top + i * STEP_Y }));
        });
        width = Math.max(width, blockWidth);
        top += rows.length * STEP_Y + BLOCK_GAP;
      }
      const perRow = Math.max(3, Math.floor((width + GAP_X) / (NODE_W + GAP_X)));
      loose.forEach((id, k) => placed.set(id, { x: (k % perRow) * (NODE_W + GAP_X), y: top + Math.floor(k / perRow) * STEP_Y }));
      return nodes.map((n) => ({ ...n, ...placed.get(n.id), w: NODE_W, h: n.kind === "run" ? RUN_H : DOC_H }));
    }

    /** A rank wider than `cols`, packed into rows class by class: a class starts a new row unless it fits beside the last one. */
    function wrap(row, cols, byId) {
      if (row.length <= cols) return [row];
      const classOf = (id) => (byId.get(id).kind === "run" ? "run" : byId.get(id).cls);
      const order = (c) => { const at = CLASS_ORDER.indexOf(c); return at < 0 ? CLASS_ORDER.length : at; };
      const groups = Object.entries(Object.groupBy(row, classOf)).sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b)).map(([, ids]) => ids);
      const out = [];
      for (const ids of groups) {
        for (let at = 0; at < ids.length; at += cols) {
          const chunk = ids.slice(at, at + cols);
          const last = out.at(-1);
          if (last && last.length + chunk.length <= cols) last.push(...chunk);
          else out.push([...chunk]);
        }
      }
      return out;
    }

    function bounds(nodes) {
      if (nodes.length === 0) return { x: 0, y: 0, w: 1, h: 1 };
      const x = Math.min(...nodes.map((n) => n.x)), y = Math.min(...nodes.map((n) => n.y));
      return { x, y, w: Math.max(...nodes.map((n) => n.x + n.w)) - x, h: Math.max(...nodes.map((n) => n.y + n.h)) - y };
    }
    const clamp = (k) => Math.min(MAX_K, Math.max(MIN_K, k));
    /** The dot grid's pitch on screen: the world's 16-unit grid, doubled until the dots are at least 12 px apart, so zooming out never turns it into noise. */
    function dotPitch(k) {
      let pitch = 16 * k;
      while (pitch < 12) pitch *= 2;
      return pitch;
    }
    function fitCamera(nodes, size) {
      const b = bounds(nodes);
      const k = clamp(Math.min(1, (size.w - 64) / b.w, (size.h - 112) / b.h));
      return { k, x: (size.w - b.w * k) / 2 - b.x * k, y: Math.max(28, (size.h - 40 - b.h * k) / 2) - b.y * k };
    }
    const focusCamera = (n, size, k) => ({ k, x: size.w / 2 - (n.x + n.w / 2) * k, y: size.h / 2 - (n.y + n.h / 2) * k });
    const onScreen = (n, cam) => ({ left: cam.x + n.x * cam.k, top: cam.y + n.y * cam.k, width: n.w * cam.k, height: n.h * cam.k });
    /** The unfolded node: a card in the middle of the stage, its neighbours still in sight around it. */
    function cardRect(size, want) {
      const width = Math.max(0, Math.min(size.w - 24, 420));
      const height = Math.max(0, Math.min(size.h - 52, want));
      return { left: (size.w - width) / 2, top: Math.max(16, (size.h - height) / 2 - 16), width, height };
    }
    /** The expanded card: the whole stage but the minimap and zoom row. */
    const panelRect = (size) => ({ left: 12, top: 12, width: Math.max(0, size.w - 24), height: Math.max(0, size.h - 56) });

    // ── Nodes ─────────────────────────────────────────────────────────────
    function Strip({ journal, className = "trs-strip" }) {
      const tasks = tasksOf(journal);
      if (tasks.length === 0) return h("span", { className: `${className} is-empty`, "aria-hidden": true }, h("i"), h("i"), h("i"));
      return h("span", { className, "aria-hidden": true }, tasks.map((task, k) => h("i", { key: k, className: tone(task.status) })));
    }
    function runLine(node, journal) {
      const tasks = tasksOf(journal);
      const done = tasks.filter((t) => t.status === "completed").length;
      const current = tasks.find((t) => t.status === "running" || t.status === "failed");
      if (node.latest.errorMessage) return node.latest.errorMessage;
      if (node.status === "queued") return `queued · ${age(node.latest.startedAt)}`;
      if (!TERMINAL.has(node.status)) return [tasks.length ? `${done}/${tasks.length} tasks` : node.latest.execution, current && taskName(current), age(node.latest.startedAt)].filter(Boolean).join(" · ");
      return [tasks.length ? `${tasks.length} tasks` : node.latest.execution, current && taskName(current), age(node.latest.startedAt)].filter(Boolean).join(" · ");
    }
    function Node({ node, journal, zoomed, open }) {
      const common = { type: "button", className: `trs-node${node.mine ? " is-mine" : ""}`, style: { left: node.x, top: node.y, width: node.w, minHeight: node.h },
        "data-hint": zoomed ? undefined : node.kind === "run" ? "Click to zoom into its journal" : "Click to read it", onClick: (event) => { event.stopPropagation(); open(node.id); }, tabIndex: zoomed ? -1 : 0 };
      if (node.kind === "run") {
        return h("button", { ...common, "aria-label": `${node.name}, ${node.status}. Zoom into its journal` },
          h("span", { className: "trs-row" }, h("b", { className: "trs-grow trs-clip" }, node.name), badge(node.status)),
          h(Strip, { journal }),
          h("small", { className: "trs-mono trs-clip" }, runLine(node, journal)));
      }
      const t = CLASS_TONE[node.cls] ?? "muted";
      return h("button", { ...common, "aria-label": `${node.name}, ${node.cls}. Zoom into it` },
        h("span", { className: "trs-row" }, h("b", { className: "trs-grow trs-clip" }, node.name),
          h("span", { className: `trs-badge tone-${node.status === "draft" ? "amber" : t}` }, h("i"), node.status === "draft" ? "Draft" : node.cls)),
        h("small", { className: "trs-clip" }, node.detail));
    }
    function Edges({ nodes, links }) {
      const at = new Map(nodes.map((n) => [n.id, n]));
      return h("svg", { width: 1, height: 1 }, links.map((l, k) => {
        const a = at.get(l.from), b = at.get(l.to);
        if (!a || !b) return null;
        const [up, down] = a.y <= b.y ? [a, b] : [b, a];
        let d;
        if (up.y === down.y) {
          const [left, right] = up.x <= down.x ? [up, down] : [down, up];
          d = `M${left.x + left.w} ${left.y + left.h / 2} C${left.x + left.w + 24} ${left.y + left.h / 2} ${right.x - 24} ${right.y + right.h / 2} ${right.x} ${right.y + right.h / 2}`;
        } else {
          const x1 = up.x + up.w / 2, y1 = up.y + up.h, x2 = down.x + down.w / 2, y2 = down.y, mid = (y1 + y2) / 2;
          d = `M${x1} ${y1} C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`;
        }
        const contradicts = l.role === "contradicts";
        return h("g", { key: k }, h("path", { d, className: contradicts ? "is-contradicts" : undefined }),
          contradicts && h("text", { x: (up.x + down.x + up.w) / 2 + 8, y: (up.y + up.h + down.y) / 2 }, "@contradicts"));
      }));
    }

    // ── Zoomed in: a run's journal ────────────────────────────────────────
    function LogTail({ base, stream, live, revision }) {
      const key = `${base}|${stream}`;
      const [log, setLog] = useState({ key, text: "", error: "", eof: false });
      const cursor = useRef({ key, offset: 0 });
      const pre = useRef(null);
      useEffect(() => {
        if (cursor.current.key !== key) {
          cursor.current = { key, offset: 0 };
          setLog({ key, text: "", error: "", eof: false });
        }
        const controller = new AbortController();
        (async () => {
          for (let page = 0; page < 8; page++) {
            const chunk = await read(query({ ...base, stream, offset: cursor.current.offset }), controller.signal);
            if (cursor.current.key !== key) return;
            cursor.current.offset = chunk.nextOffset;
            setLog((l) => (l.key === key ? { ...l, text: (l.text + chunk.text).slice(-60000), eof: chunk.eof, error: "" } : l));
            if (chunk.eof) return;
          }
        })().catch((error) => { if (!controller.signal.aborted) setLog((l) => ({ ...l, error: error.message })); });
        return () => controller.abort();
      }, [key, live ? revision : 0]);
      useLayoutEffect(() => { if (pre.current) pre.current.scrollTop = pre.current.scrollHeight; }, [log.text]);
      const lines = log.key === key ? log.text.split("\n") : [];
      if (lines.at(-1) === "") lines.pop();
      return h("section", { className: "trs-log", "aria-live": live ? "polite" : undefined },
        h("header", null, h("span", { className: `trs-label ${live ? "is-run" : ""}` }, live && h("span", { className: "trs-badge is-run" }, h("i")), `${stream === "run" ? "run.log" : stream}${live ? " · live" : ""}`),
          h("span", { className: "trs-grow" }), h("span", { className: "trs-meta" }, log.error ? "" : live ? "following" : log.eof ? "end of log" : "")),
        h("pre", { ref: pre }, log.error || (lines.length === 0 ? "(empty)" : lines.slice(-400).map((line, k) =>
          h(React.Fragment, { key: k }, /\b(error|failed|traceback|exception)\b/i.test(line) ? h("mark", null, line) : line, "\n")))));
    }
    function Assets({ base }) {
      const { data, error } = useJson(query({ ...base, stream: "assets", offset: 0 }), 0);
      if (!data) return h("p", { className: "trs-meta" }, error || "Loading…");
      if (data.assets.length === 0) return h("p", { className: "trs-meta" }, "No assets recorded.");
      return h("dl", { className: "trs-kv" }, data.assets.flatMap((a, k) => [h("dt", { key: `t${k}` }, a.title || a.ref), h("dd", { key: `d${k}` }, [a.task, a.mediaType, a.size != null && `${a.size} B`].filter(Boolean).join(" · "))]));
    }
    function short(value) {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return text === undefined ? "—" : text.length > 80 ? `${text.slice(0, 79)}…` : text;
    }
    function TaskDetail({ task }) {
      const outputs = task.outputs && typeof task.outputs === "object" && !Array.isArray(task.outputs) ? Object.entries(task.outputs) : task.outputs !== undefined ? [["value", task.outputs]] : [];
      const facts = [["status", task.status], ["ran", span(task.started_at, task.finished_at || new Date().toISOString())], ["executor", task.executor], ["reason", task.reason]].filter(([, v]) => v);
      return h("div", null,
        h("p", { className: "trs-label" }, taskName(task)),
        task.error && h("pre", { className: "trs-mono", role: "alert", style: { margin: "0 0 8px", color: "var(--trs-red)", whiteSpace: "pre-wrap" } }, task.error),
        h("dl", { className: "trs-kv" }, [...facts, ...outputs.slice(0, 12)].flatMap(([k, v]) => [h("dt", { key: `t${k}` }, k), h("dd", { key: `d${k}` }, short(v))])),
        task.outputs_pickled && h("p", { className: "trs-meta" }, task.output_preview || "Output stored as a pickle."));
    }
    function RunJournal({ node, knowledge, open, revision, shrink }) {
      const [attemptId, setAttempt] = useState(node.latest.execution);
      const attempt = node.attempts.find((a) => a.execution === attemptId) ?? node.latest;
      const live = !TERMINAL.has(attempt.status);
      const base = { run: attempt.run, execution: attempt.execution };
      const { data: journal, error } = useJson(query(base), live ? revision : 0);
      const tasks = tasksOf(journal);
      const [picked, pick] = useState("");
      const step = tasks.find((t) => taskName(t) === picked) ?? tasks.find((t) => t.status === "running" || t.status === "failed") ?? tasks.at(-1);
      const [stream, setStream] = useState("run");
      const where = [attempt.execution, attempt.backend, `started ${age(attempt.startedAt)} ago`].filter(Boolean).join(" · ");
      return h(React.Fragment, null,
        h("header", { className: "trs-panel-head" },
          h("div", { className: "trs-row" }, h("h2", { className: "trs-clip" }, node.name), h("span", { className: `trs-pill ${tone(attempt.status)}` }, h("i"), label(attempt.status)),
            h("span", { className: "trs-grow" }), h("span", { className: "trs-mono trs-clip", style: { color: "var(--trs-text2)" } }, `${attempt.experimentName || attempt.experiment} › ${node.name}`),
            iconButton("shrink", "Back to the card", shrink)),
          h("p", { className: "trs-clip" }, where),
          h(Strip, { journal })),
        h("div", { className: "trs-panel-body" },
          attempt.errorMessage && h("p", { role: "alert", className: "trs-mono", style: { color: "var(--trs-red)" } }, attempt.errorMessage),
          node.attempts.length > 1 && h("div", { className: "trs-chips", role: "group", "aria-label": "Attempts" }, node.attempts.map((a) =>
            h("button", { key: a.execution, type: "button", "aria-pressed": a.execution === attempt.execution, onClick: () => { setAttempt(a.execution); pick(""); } }, `${a.execution} · ${a.status}`))),
          h("div", { className: "trs-cols" },
            h("div", null, h("p", { className: "trs-label" }, "Journal", h("span", null, tasks.length || "")),
              tasks.length === 0 ? h("p", { className: "trs-meta" }, error || (journal ? "No journal yet: the attempt has not started its tasks." : "Loading…")) :
                h("ol", { className: "trs-steps" }, tasks.map((task) => {
                  const name = taskName(task);
                  const ended = task.status === "completed" || task.status === "failed";
                  return h("li", { key: name }, h("button", { type: "button", className: `trs-step ${tone(task.status)}`, "aria-pressed": step === task, onClick: () => pick(name) },
                    h("span", { className: "trs-row" }, h("b", { className: "trs-clip" }, name), badge(task.status), h("span", { className: "trs-grow" }),
                      h("span", { className: "trs-meta trs-mono" }, span(task.started_at, task.finished_at || (task.status === "running" ? new Date().toISOString() : undefined)))),
                    h("span", { className: `trs-bar${task.status === "running" ? " is-moving" : ""}` }, h("i", { style: ended ? { width: "100%" } : task.status === "running" ? undefined : { width: 0 } })),
                    (task.error || task.reason) && h("small", { className: "trs-clip" }, task.error || task.reason)));
                }))),
            h("div", { className: "trs-side" },
              step && h(TaskDetail, { task: step }),
              h("div", null, h("p", { className: "trs-label" }, "Knowledge from this run", h("span", null, knowledge.length || "")),
                knowledge.length === 0 ? h("p", { className: "trs-meta" }, "No document cites this run yet.") :
                  h("ul", { className: "trs-links" }, knowledge.map((doc) => h("li", { key: doc.id }, h("button", { type: "button", onClick: () => open(doc.id) },
                    glyph("doc", 14), h("span", { className: "trs-grow trs-clip trs-mono" }, doc.name), h("span", { className: "trs-meta" }, `${doc.cls} · ${age(doc.note.updatedAt)}`)))))),
              h("div", null, h("p", { className: "trs-label" }, "Output", h("span", null, attempt.execution)),
                h("div", { className: "trs-chips", role: "group", "aria-label": "Output" }, ["run", "stdout", "stderr", "assets"].map((s) =>
                  h("button", { key: s, type: "button", "aria-pressed": s === stream, onClick: () => setStream(s) }, s === "run" ? "run.log" : s)))))),
          stream === "assets" ? h(Assets, { base }) : h(LogTail, { base, stream, live, revision })));
    }

    // ── Zoomed in: a document ─────────────────────────────────────────────
    // Text and tables become React nodes. HTML from a document is never injected.
    function documentBlocks(text, follow) {
      const inline = (line) => line.split(/(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`)/g).map((part, key) => {
        if (part.startsWith("**")) return h("strong", { key }, part.slice(2, -2));
        if (part.startsWith("`")) return h("code", { key }, part.slice(1, -1));
        const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        if (link && /^[\w./-]+\.md$/.test(link[2])) return h("button", { key, type: "button", onClick: () => follow(link[2]) }, link[1]);
        return link ? h("span", { key, title: link[2] }, link[1]) : part;
      });
      const blocks = [];
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith("```")) {
          const code = [];
          while (++i < lines.length && !lines[i].startsWith("```")) code.push(lines[i]);
          blocks.push(h("pre", { key: i }, code.join("\n")));
        } else if (line.startsWith("|") && /^\|[ |:-]+$/.test(lines[i + 1] ?? "")) {
          const row = (cells, tag, key) => h("tr", { key }, cells.trim().replace(/^\||\|$/g, "").split("|").map((cell, k) => h(tag, { key: k }, inline(cell.trim()))));
          const head = row(line, "th", 0);
          const body = [];
          i++;
          while ((lines[i + 1] ?? "").startsWith("|")) { i++; body.push(row(lines[i], "td", i)); }
          blocks.push(h("table", { key: i }, h("thead", null, head), h("tbody", null, body)));
        } else if (line.trim()) {
          blocks.push(h(line.startsWith("# ") ? "h2" : line.startsWith("##") ? "h3" : "p", { key: i }, inline(line.replace(/^#+ /, ""))));
        }
      }
      return blocks;
    }
    function DocumentView({ node, neighbours, open, revision, shrink }) {
      const { data, error } = useJson(query({ note: node.id }), revision);
      const follow = (href) => {
        const target = new URL(href, `https://doc/${node.id}`).pathname.slice(1);
        if (neighbours.some((n) => n.node.id === target) || target === node.id) open(target);
      };
      return h(React.Fragment, null,
        h("header", { className: "trs-panel-head" },
          h("div", { className: "trs-row" }, h("h2", { className: "trs-clip" }, node.name),
            h("span", { className: `trs-pill tone-${CLASS_TONE[node.cls] ?? "muted"}` }, h("i"), node.cls), node.status && h("span", { className: "trs-meta" }, node.status),
            h("span", { className: "trs-grow" }), h("span", { className: "trs-mono trs-clip", style: { color: "var(--trs-text2)" } }, node.id),
            iconButton("shrink", "Back to the card", shrink)),
          node.note.title && h("p", { className: "trs-clip" }, node.note.title)),
        h("div", { className: "trs-panel-body" }, h("div", { className: "trs-cols", style: { gridTemplateColumns: "minmax(0,2fr) minmax(0,1fr)" } },
          h("article", { className: "trs-doc" }, data ? documentBlocks(data.body, follow) : h("p", { className: "trs-meta" }, error || "Loading…")),
          h("div", { className: "trs-side" }, h("div", null, h("p", { className: "trs-label" }, "Linked", h("span", null, neighbours.length || "")),
            neighbours.length === 0 ? h("p", { className: "trs-meta" }, "Nothing links here yet.") :
              h("ul", { className: "trs-links" }, neighbours.map(({ node: n, role }) => h("li", { key: n.id + role }, h("button", { type: "button", onClick: () => open(n.id) },
                n.kind === "run" ? h("span", { className: `trs-badge ${tone(n.status)}` }, h("i")) : glyph("doc", 14),
                h("span", { className: "trs-grow trs-clip trs-mono" }, n.name), h("span", { className: "trs-meta" }, `@${role}`))))))))));
    }

    // ── Zoomed in: the card a node unfolds into ──────────────────────────
    function cardHead(node, pill, line, expand, extra) {
      return h("header", { className: "trs-panel-head trs-card-head" },
        h("div", { className: "trs-row" }, h("h2", { className: "trs-clip" }, node.name), pill, h("span", { className: "trs-grow" }),
          h("button", { type: "button", className: "trs-icon", title: "Open the full view", "aria-label": "Open the full view", onClick: expand }, glyph("expand"))),
        h("p", { className: "trs-clip" }, line), extra);
    }
    function RunCard({ node, journal, knowledge, open, expand }) {
      const tasks = tasksOf(journal);
      const attempt = node.latest;
      return h(React.Fragment, null,
        cardHead(node, h("span", { className: `trs-pill ${tone(attempt.status)}` }, h("i"), label(attempt.status)),
          [`${attempt.experimentName || attempt.experiment} › ${node.name}`, attempt.execution, age(attempt.startedAt)].filter(Boolean).join(" · "), expand, h(Strip, { journal })),
        h("div", { className: "trs-panel-body trs-card-body" },
          attempt.errorMessage && h("p", { role: "alert", className: "trs-mono trs-clip", style: { color: "var(--trs-red)" } }, attempt.errorMessage),
          tasks.length === 0 ? h("p", { className: "trs-meta" }, journal ? "No journal yet." : "Loading…") :
            h("ol", { className: "trs-mini" }, tasks.map((task) => h("li", { key: taskName(task) },
              h("span", { className: `trs-badge ${tone(task.status)}` }, h("i")), h("span", { className: "trs-grow trs-clip" }, taskName(task)),
              h("span", { className: "trs-meta trs-mono" }, span(task.started_at, task.finished_at || (task.status === "running" ? new Date().toISOString() : undefined)) || label(task.status))))),
          knowledge.length > 0 && h("div", { className: "trs-chips" }, knowledge.map((doc) => h("button", { key: doc.id, type: "button", onClick: () => open(doc.id), title: doc.cls }, doc.name)))));
    }
    function DocCard({ node, neighbours, open, expand, revision }) {
      const { data, error } = useJson(query({ note: node.id }), revision);
      return h(React.Fragment, null,
        cardHead(node, h("span", { className: `trs-pill tone-${CLASS_TONE[node.cls] ?? "muted"}` }, h("i"), node.cls), node.note.title || node.id, expand),
        h("div", { className: "trs-panel-body trs-card-body" },
          h("article", { className: "trs-doc trs-excerpt" }, data ? documentBlocks(data.body, () => expand()).slice(0, 6) : h("p", { className: "trs-meta" }, error || "Loading…")),
          neighbours.length > 0 && h("div", { className: "trs-chips" }, neighbours.map(({ node: n, role }) => h("button", { key: n.id + role, type: "button", onClick: () => open(n.id), title: `@${role}` }, n.name)))));
    }

    // ── The canvas ────────────────────────────────────────────────────────
    function Minimap({ nodes, cam, size, onClick }) {
      const b = bounds(nodes);
      const pad = 40;
      const view = { x: -cam.x / cam.k, y: -cam.y / cam.k, w: size.w / cam.k, h: size.h / cam.k };
      return h("button", { type: "button", className: "trs-minimap", title: "Zoom to fit", "aria-label": "Zoom to fit", onClick },
        h("svg", { width: "100%", height: "100%", viewBox: `${b.x - pad} ${b.y - pad} ${b.w + 2 * pad} ${b.h + 2 * pad}`, preserveAspectRatio: "xMidYMid meet" },
          nodes.map((n) => h("rect", { key: n.id, x: n.x, y: n.y, width: n.w, height: n.h, rx: 8, className: n.kind === "run" && !TERMINAL.has(n.status) ? "is-live" : "is-node" })),
          h("rect", { x: view.x, y: view.y, width: view.w, height: view.h, rx: 6, className: "is-view" })));
    }

    function Canvas({ graph, journals, focus, setFocus, expanded, setExpanded, revision, size }) {
      const stageRef = useRef(null);
      const timer = useRef(0);
      const [panning, setPanning] = useState(false);
      const nodes = graph.nodes;
      const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
      const [cam, setCam] = useState(null);
      const [anim, setAnim] = useState(false);
      const [panel, setPanel] = useState(null);
      const drag = useRef(null);
      const camera = cam ?? fitCamera(nodes, size);
      const fitted = () => fitCamera(nodes, size);
      const ease = () => { setAnim(true); clearTimeout(timer.current); timer.current = setTimeout(() => setAnim(false), EASE_MS + 40); };

      // Focus is the one fact the parent owns; the camera and the panel follow it.
      useEffect(() => {
        const node = focus ? byId.get(focus) : undefined;
        const k = expanded ? FULL_K : CARD_K;
        if (node) {
          ease();
          if (panel?.open) { setPanel({ id: node.id, open: true }); setCam(focusCamera(node, size, k)); return; }
          setPanel({ id: node.id, open: false, rect: onScreen(node, camera) });
          const frame = requestAnimationFrame(() => requestAnimationFrame(() => { setCam(focusCamera(node, size, k)); setPanel({ id: node.id, open: true }); }));
          return () => cancelAnimationFrame(frame);
        }
        if (!panel) return undefined;
        const back = fitted();
        const was = byId.get(panel.id);
        ease();
        setCam(back);
        setPanel(was ? { id: panel.id, open: false, closing: true, rect: onScreen(was, back) } : null);
        const timer = setTimeout(() => setPanel((p) => (p?.closing ? null : p)), EASE_MS + 20);
        return () => clearTimeout(timer);
      }, [focus, expanded, byId]);
      // A resized stage refits the overview, or recentres the focused node.
      useEffect(() => {
        const node = focus ? byId.get(focus) : undefined;
        setCam(node ? focusCamera(node, size, expanded ? FULL_K : CARD_K) : null);
      }, [size.w, size.h]);

      function zoomAt(k, px, py) {
        const next = clamp(k);
        setCam({ k: next, x: px - ((px - camera.x) / camera.k) * next, y: py - ((py - camera.y) / camera.k) * next });
      }
      function nearest(px, py) {
        const wx = (px - camera.x) / camera.k, wy = (py - camera.y) / camera.k;
        let best, distance = 160;
        for (const n of nodes) {
          const dx = Math.max(n.x - wx, 0, wx - n.x - n.w), dy = Math.max(n.y - wy, 0, wy - n.y - n.h);
          const d = Math.hypot(dx, dy);
          if (d < distance) { best = n; distance = d; }
        }
        return best;
      }
      useEffect(() => {
        const stage = stageRef.current;
        if (!stage) return undefined;
        const onWheel = (event) => {
          if (event.target.closest?.(".trs-panel")) return;
          event.preventDefault();
          // Zoomed in, the wheel walks the levels: overview ↔ card ↔ full view.
          if (focus) {
            if (event.deltaY < 0 && !expanded) setExpanded(true);
            else if (event.deltaY > 0) { if (expanded) setExpanded(false); else setFocus(""); }
            return;
          }
          const rect = stage.getBoundingClientRect();
          const px = event.clientX - rect.left, py = event.clientY - rect.top;
          const k = camera.k * Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015));
          const node = k >= UNFOLD_K ? nearest(px, py) : undefined;
          if (node) setFocus(node.id);
          else { setAnim(false); zoomAt(Math.min(k, UNFOLD_K - 0.01), px, py); }
        };
        stage.addEventListener("wheel", onWheel, { passive: false });
        return () => stage.removeEventListener("wheel", onWheel);
      });

      const onPointerDown = (event) => {
        if (focus || event.button !== 0 || event.target.closest(".trs-node,.trs-panel,.trs-zoom,.trs-minimap")) return;
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, cam: camera };
        event.currentTarget.setPointerCapture(event.pointerId);
        setAnim(false);
        setPanning(true);
      };
      const onPointerMove = (event) => {
        const d = drag.current;
        if (!d || d.id !== event.pointerId) return;
        setCam({ ...d.cam, x: d.cam.x + event.clientX - d.x, y: d.cam.y + event.clientY - d.y });
      };
      const onPointerUp = () => { drag.current = null; setPanning(false); };
      const step = (factor) => {
        if (focus) {
          if (factor > 1) setExpanded(true);
          else if (expanded) setExpanded(false);
          else setFocus("");
          return;
        }
        ease();
        const k = camera.k * factor;
        if (k >= UNFOLD_K) {
          const node = nearest(size.w / 2, size.h / 2);
          if (node) { setFocus(node.id); return; }
        }
        zoomAt(Math.min(k, UNFOLD_K - 0.01), size.w / 2, size.h / 2);
      };
      const toFit = () => { if (focus) setFocus(""); else { ease(); setCam(null); } };

      const opened = panel ? byId.get(panel.id) : undefined;
      const knowledgeOf = (id) => graph.links.filter((l) => l.to === id || l.from === id).map((l) => byId.get(l.to === id ? l.from : l.to)).filter((n) => n && n.kind === "doc");
      const neighboursOf = (id) => graph.links.filter((l) => l.to === id || l.from === id).map((l) => ({ node: byId.get(l.to === id ? l.from : l.to), role: l.role })).filter((n) => n.node);
      // A run's card is as tall as its task list and cited documents; a document's shows its opening.
      const want = (n) => n.kind !== "run" ? 320 : Math.max(180, 100 + 26 * Math.max(1, tasksOf(journals[n.id]).length) + (knowledgeOf(n.id).length > 0 ? 76 : 0) + (n.latest.errorMessage ? 26 : 0));
      const rect = panel ? (panel.open ? (expanded ? panelRect(size) : cardRect(size, want(byId.get(panel.id) ?? {}))) : panel.rect) : undefined;
      return h("div", {
        ref: stageRef, className: `trs-stage${anim ? " is-anim" : ""}${panning ? " is-panning" : ""}`, onPointerDown, onPointerMove, onPointerUp, onPointerCancel: onPointerUp,
        style: { backgroundSize: `${dotPitch(camera.k)}px ${dotPitch(camera.k)}px`, backgroundPosition: `${camera.x}px ${camera.y}px` },
      },
        h("div", { className: `trs-world${anim ? " is-anim" : ""}${focus ? " is-zoomed" : ""}`, style: { transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.k})` } },
          h(Edges, { nodes, links: graph.links }),
          nodes.map((n) => h(Node, { key: n.id, node: n, journal: journals[n.id], zoomed: !!focus, open: setFocus }))),
        opened && h("section", { className: `trs-panel${panel.open ? " is-open" : ""}`, style: rect, "aria-label": opened.name, onPointerDown: (e) => e.stopPropagation() },
          expanded ? (opened.kind === "run" ? h(RunJournal, { key: opened.id, node: opened, knowledge: knowledgeOf(opened.id), open: setFocus, revision, shrink: () => setExpanded(false) }) :
            h(DocumentView, { key: opened.id, node: opened, neighbours: neighboursOf(opened.id), open: setFocus, revision, shrink: () => setExpanded(false) })) :
            opened.kind === "run" ? h(RunCard, { key: opened.id, node: opened, journal: journals[opened.id], knowledge: knowledgeOf(opened.id), open: setFocus, expand: () => setExpanded(true) }) :
              h(DocCard, { key: opened.id, node: opened, neighbours: neighboursOf(opened.id), open: setFocus, expand: () => setExpanded(true), revision })),
        h(Minimap, { nodes, cam: camera, size, onClick: toFit }),
        h("div", { className: "trs-zoom" },
          h("button", { type: "button", "aria-label": "Zoom out", title: "Zoom out", onClick: () => step(1 / 1.25) }, glyph("minus", 14)),
          h("output", { "aria-live": "polite" }, `${Math.round(camera.k * 100)}%`),
          h("button", { type: "button", "aria-label": "Zoom in", title: "Zoom in", onClick: () => step(1.25) }, glyph("plus", 14)),
          h("button", { type: "button", "aria-label": "Zoom to fit", title: "Zoom to fit", onClick: toFit }, glyph("fit", 14))));
    }

    /** Journals of the run nodes, for their strips; a live run's is read again each poll. */
    function useJournals(nodes, revision) {
      const [journals, setJournals] = useState({});
      const runs = nodes.filter((n) => n.kind === "run");
      const key = runs.map((n) => `${n.id}/${n.latest.execution}/${n.status}`).join("|");
      useEffect(() => {
        const controller = new AbortController();
        for (const n of runs) {
          if (journals[n.id]?.execution === n.latest.execution && TERMINAL.has(n.status) && journals[n.id].status === n.status) continue;
          read(query({ run: n.latest.run, execution: n.latest.execution }), controller.signal).then(
            (journal) => setJournals((all) => ({ ...all, [n.id]: { ...journal, execution: n.latest.execution } })),
            () => undefined,
          );
        }
        return () => controller.abort();
      }, [key, revision]);
      return journals;
    }

    function useSize(ref) {
      const [size, setSize] = useState({ w: 0, h: 0 });
      useLayoutEffect(() => {
        const observer = new ResizeObserver(([entry]) => setSize({ w: Math.round(entry.contentRect.width), h: Math.round(entry.contentRect.height) }));
        observer.observe(ref.current);
        return () => observer.disconnect();
      }, []);
      return size;
    }

    function Research({ sessionId, sessionRevision, chat, screen }) {
      const [revision, setRevision] = useState(0);
      const [focus, setFocusTo] = useState("");
      const [expanded, setExpanded] = useState(false);
      // Leaving the canvas folds the full view too; moving between nodes keeps the level.
      const setFocus = (id) => { if (!id) setExpanded(false); setFocusTo(id); };
      const out = () => (expanded ? setExpanded(false) : setFocus(""));
      const bodyRef = useRef(null);
      const size = useSize(bodyRef);
      const documents = useJson(query({ graph: "1" }), revision);
      const runs = useJson(query({ runs: "1" }), revision);
      const session = useJson(sessionId ? query({ session: sessionId }) : null, `${revision}/${sessionRevision}`);
      const mine = useMemo(() => new Set((session.data?.executions ?? []).map((e) => e.run)), [session.data]);
      const graph = useMemo(() => {
        const built = buildGraph(documents.data?.notes ?? [], documents.data?.edges ?? [], runs.data?.executions ?? [], mine);
        return { nodes: layout(built.nodes, built.links, size), links: built.links };
      }, [documents.data, runs.data, mine, size.w, size.h]);
      const journals = useJournals(graph.nodes, revision);
      const live = graph.nodes.filter((n) => n.kind === "run" && !TERMINAL.has(n.status));
      useEffect(() => {
        if (live.length === 0) return undefined;
        const timer = setInterval(() => { if (document.visibilityState === "visible") setRevision((n) => n + 1); }, POLL_MS);
        return () => clearInterval(timer);
      }, [live.length]);
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== "Escape" || !focus || !bodyRef.current?.closest(".trs")?.contains(event.target) || event.target.closest?.("input,textarea,[contenteditable=true]")) return;
          out();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
      }, [focus, expanded]);
      const focused = graph.nodes.find((n) => n.id === focus);
      const project = runs.data?.executions?.[0]?.projectName || "Research";
      const headline = live.find((n) => n.mine) ?? live[0];
      const error = documents.error || runs.error || session.error;
      const loading = !documents.data && !documents.error;
      return h("div", { className: "trs" }, h("style", null, CSS),
        h("header", { className: "trs-head" },
          focus && iconButton("back", "Zoom out", out),
          h("nav", { className: "trs-crumbs trs-grow", "aria-label": "Canvas" },
            h("span", { className: "trs-clip" }, project), h("span", { "aria-hidden": true }, "/"),
            focused ? h("button", { type: "button", onClick: () => setFocus("") }, "Knowledge") : h("b", null, "Knowledge"),
            focused && h("span", { "aria-hidden": true }, "/"),
            focused && (expanded ? h("button", { type: "button", className: "trs-clip", onClick: () => setExpanded(false) }, focused.name) : h("b", { className: "trs-clip" }, focused.name))),
          headline && h("button", { type: "button", className: "trs-pill is-run", onClick: () => setFocus(headline.id), title: "Zoom into it" }, h("i"), `${headline.name} ${headline.status}`),
          h("span", { className: "trs-meta" }, focus ? "Esc to zoom out" : `${graph.nodes.filter((n) => n.kind === "doc").length} docs · ${graph.nodes.filter((n) => n.kind === "run").length} runs`),
          iconButton("refresh", "Refresh", () => setRevision((n) => n + 1)),
          screen && iconButton(screen.full ? "aside" : "full", screen.full ? "Back beside the chat" : "Full screen with the chat below", (event) => {
            if (focused) setExpanded(!screen.full);
            screen.toggle(event);
          })),
        error && h("p", { className: "trs-banner", role: "alert" }, error),
        h("div", { ref: bodyRef, className: "trs-body" },
          size.w > 0 && graph.nodes.length > 0 ? h(Canvas, { graph, journals, focus: focused ? focus : "", setFocus, expanded, setExpanded, revision, size }) :
            h("div", { className: "trs-stage" }, h("p", { className: "trs-empty" }, loading ? "Loading…" : error ? "Research cannot read the Molab project." :
              "Nothing to show yet: no knowledge documents and no runs in this Molab project."))),
        chat && h("div", { className: "tack-chat" }, chat));
    }

    /**
     * Fullscreen, Research covers the conversation, so it carries the session's
     * own chat at its foot: a few recent turns and the composer, DSH's shared
     * Conversation content as its sidebar chat embeds it.
     */
    function useSessionRevision(useProjection) {
      const tasks = useProjection ? useProjection("tackTasks") : undefined;
      const [seen, bump] = useState(0);
      useEffect(() => bump((n) => n + 1), [tasks]);
      return seen;
    }
    function ResearchTab({ sessionId, useProjection, useTabInfo, renderSlot, fullScreen }) {
      const seen = useSessionRevision(useProjection);
      const covered = useTabInfo?.().sidebar.fullscreen ?? false;
      return h(Research, { key: sessionId, sessionId, sessionRevision: seen, chat: covered && renderSlot ? renderSlot(CHAT_SLOT, {}) : null, screen: { full: covered, toggle: fullScreen } });
    }
    function ResearchScreen({ sessionId, useProjection, renderSlot, aside }) {
      const seen = useSessionRevision(useProjection);
      return h(Research, { key: sessionId ?? "", sessionId, sessionRevision: seen, chat: sessionId ? renderSlot(PANEL_CHAT_SLOT, {}) : null, screen: { full: true, toggle: aside } });
    }
    /**
     * Research lives beside the chat: every session this host opens shows the
     * Research tab, from its first message, not only once it starts compute.
     * Each visit opens it again (closed, it stays closed until the next visit).
     */
    function openBesideChat(ctx) {
      let last;
      const open = () => {
        const sessionId = ctx.sidebarRight.mounted.getSnapshot();
        if (sessionId === last) return;
        last = sessionId;
        // `mounted` changes before React renders the session's sidebar seat: open after that commit.
        if (sessionId !== undefined) setTimeout(() => ctx.sidebarRight.openTab("research", { params: { sessionId } }), 0);
      };
      open();
      return ctx.sidebarRight.mounted.subscribe(open);
    }

    /**
     * Full screen is a mode: picking another session in the list keeps Research
     * full (DSH shows that session's Conversation; Research takes the frame
     * back), and only "Back beside the chat" or another panel leaves it.
     */
    function fullScreenMode(layout) {
      let previous = layout.panelInfo.getSnapshot().activePanelId;
      let leaving = false;
      const off = layout.panelInfo.subscribe(() => {
        const now = layout.panelInfo.getSnapshot().activePanelId;
        if (previous === PANEL && now === null && !leaving) setTimeout(() => layout.selectPanel(PANEL), 0);
        if (now !== PANEL) leaving = false;
        previous = now;
      });
      return { off, enter: () => layout.selectPanel(PANEL), leave: () => { leaving = true; layout.selectPanel(null); } };
    }

    return {
      inject: ["slots", "layout", "sidebarRight", "sidebarRightTabs"],
      apply(ctx) {
        let mode;
        ctx.effect(() => { mode = fullScreenMode(ctx.layout); return mode.off; }, "tack-research: full screen mode");
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL, children: { [PANEL_SLOT]: { kind: "single", scope: "session-maybe" } } }, ({ renderSlot }) => renderSlot(PANEL_SLOT, {})));
        ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register({ name: PANEL_SLOT, children: { [PANEL_CHAT_SLOT]: { kind: "single", scope: "session" } }, inject: () => ({ aside: () => mode.leave() }) }, ResearchScreen));
        ctx.slots.inject(PANEL_CHAT_SLOT, () => ctx.slots.register({ name: PANEL_CHAT_SLOT }, (props) => h(ChatDock, props)));
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: "research", priority: "extension", title: () => "Research" }), "tack-research: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID, children: { [CHAT_SLOT]: { kind: "single", scope: "session" } }, inject: () => ({ fullScreen: (event) => {
          if (ctx.sidebarRight.commandTarget) togglePluginFullscreen(ctx.sidebarRight, event);
          else mode.enter();
        } }) }, ResearchTab));
        ctx.slots.inject(CHAT_SLOT, () => ctx.slots.register({ name: CHAT_SLOT }, (props) => h(ChatDock, props)));
        ctx.effect(() => openBesideChat(ctx), "tack-research: open beside the chat");
      },
    };
  },
});
