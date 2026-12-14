/* Autodev panel. DSH supplies React through its browser module table: no second React root, no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/autodev",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState } = React;
    /* Plugin viewer */
    /* Plugin chat */
    const ENDPOINT = "api/tack/autodev";
    const PANEL_SLOT = "tack.autodev.panel";
    const CHAT_SLOT = "tack.autodev.chat";
    const POLL_MS = 3000;

    const CSS = `
.twf { --twf-bg:var(--tack-paper,#fff); --twf-surface:var(--tack-paper,#fff); --twf-soft:var(--tack-canvas,#f5f8fc); --twf-line:var(--tack-edge,#dbe2ed); --twf-ink:var(--tack-ink,#172137); --twf-muted:var(--tack-muted,#52627c); --twf-faint:var(--tack-muted,#52627c); --twf-text2:var(--tack-muted,#52627c);
  --twf-blue:var(--tack-accent,#2959cc); --twf-green:var(--tack-success,#087956); --twf-amber:var(--tack-warning,#8a530b); --twf-red:var(--tack-danger,#b22640); --twf-ring:var(--tack-selection,#e8efff); --twf-track:var(--tack-edge,#dbe2ed); --twf-dots:var(--tack-dot,#d1dbe9);
  --twf-mono:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;
  display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; width:100%; height:100%; overflow:hidden; container-type:inline-size;
  padding-top:var(--dsh-frame-top-clearance,0px); background:var(--twf-bg); color:var(--twf-ink); font:13px/1.5 var(--dsw-font-family,system-ui,sans-serif); }
.twf * { box-sizing:border-box; }
.twf h1,.twf h2,.twf h3,.twf p { margin:0; }
.twf button,.twf textarea,.twf select { font:inherit; color:inherit; }
.twf button { cursor:pointer; }
.twf button:disabled { opacity:.45; cursor:default; }
.twf :focus-visible { outline:2px solid var(--twf-blue); outline-offset:2px; }
.twf-head { display:flex; align-items:center; gap:12px; padding:14px 20px; border-bottom:1px solid var(--twf-line); background:var(--twf-surface); }
.twf-head h1 { font-size:15px; font-weight:650; }
.twf-path { font-family:var(--twf-mono); font-size:12px; color:var(--twf-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.twf-grow { flex:1; }
.twf-body { flex:1; min-height:0; display:grid; grid-template-columns:minmax(260px,360px) 1fr; }
.twf-col { min-height:0; overflow:auto; padding:16px 20px; }
.twf-col + .twf-col { border-left:1px solid var(--twf-line); }
.twf-eyebrow { font-size:11px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--twf-muted); margin:4px 0 10px; }
.twf-card { background:var(--twf-surface); border:1px solid var(--twf-line); border-radius:10px; padding:12px 14px; margin-bottom:10px; }
.twf-card.is-active { border-color:var(--twf-blue); box-shadow:0 0 0 3px var(--twf-ring); }
.twf-row { display:flex; align-items:center; gap:8px; min-width:0; }
.twf-name { font-weight:600; font-family:var(--twf-mono); font-size:12.5px; }
.twf-desc { color:var(--twf-muted); margin-top:4px; }
.twf-tag { font-size:11px; padding:1px 7px; border-radius:99px; background:var(--twf-soft); color:var(--twf-muted); white-space:nowrap; }
.twf-chips { display:flex; flex-wrap:wrap; gap:4px; margin-top:8px; }
.twf-chip { font-size:11px; padding:1px 7px; border-radius:6px; border:1px solid var(--twf-line); color:var(--twf-muted); }
.twf-chip.is-now { border-color:var(--twf-blue); color:var(--twf-blue); font-weight:600; }
.twf-chip.is-done { color:var(--twf-green); border-color:transparent; background:var(--twf-soft); }
.twf-btn { border:1px solid var(--twf-line); background:var(--twf-surface); border-radius:7px; padding:4px 11px; }
.twf-btn:hover:not(:disabled) { border-color:var(--twf-faint); }
.twf-btn.is-primary { background:var(--twf-blue); border-color:var(--twf-blue); color:var(--tack-on-accent,#fff); }
.twf-btn.is-danger { color:var(--twf-red); }
.twf-form { margin-top:10px; display:grid; gap:8px; }
.twf-form label { display:grid; gap:4px; font-size:12px; color:var(--twf-muted); }
.twf-form textarea, .twf-form select { width:100%; border:1px solid var(--twf-line); border-radius:7px; background:var(--twf-bg); padding:6px 8px; }
.twf-form textarea { min-height:110px; font-family:var(--twf-mono); font-size:12px; resize:vertical; }
.twf-problem { color:var(--twf-amber); margin-top:6px; font-size:12px; }
.twf-error { color:var(--twf-red); }
.twf-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--twf-faint); }
.twf-dot.is-running { background:var(--twf-blue); animation:twf-pulse 1.6s ease-in-out infinite; }
.twf-dot.is-completed { background:var(--twf-green); }
.twf-dot.is-failed, .twf-dot.is-error { background:var(--twf-red); }
.twf-dot.is-cancelled { background:var(--twf-amber); }
@keyframes twf-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .twf-dot.is-running { animation:none; } }
.twf-runs button.twf-card { display:block; width:100%; text-align:left; }
.twf-meta { color:var(--twf-muted); font-size:12px; }
.twf-mono { font-family:var(--twf-mono); font-size:12px; }
.twf-table { width:100%; border-collapse:collapse; margin-top:6px; }
.twf-table td { padding:5px 6px; border-top:1px solid var(--twf-line); vertical-align:top; }
.twf-table td:first-child { width:28px; color:var(--twf-muted); }
.twf-log { margin-top:6px; max-height:260px; overflow:auto; background:var(--twf-soft); border-radius:8px; padding:8px 10px; font-family:var(--twf-mono); font-size:11.5px; white-space:pre-wrap; overflow-wrap:anywhere; }
.twf-log .is-phase { color:var(--twf-blue); font-weight:600; }
.twf-pre { margin:6px 0 0; max-height:320px; overflow:auto; background:var(--twf-soft); border-radius:8px; padding:8px 10px; font-family:var(--twf-mono); font-size:11.5px; white-space:pre-wrap; overflow-wrap:anywhere; }
.twf-section { margin-top:16px; }
.twf-empty { color:var(--twf-muted); padding:24px 0; }
/* The Autodev pane (Figma: Tack / Design / "Autodev pane — running, wave 2"). */
.tad { display:flex; flex-direction:column; flex:1; min-height:0; }
.tad-row { display:flex; align-items:center; gap:8px; min-width:0; }
.tad-grow { flex:1; min-width:0; }
.tad-mono { font-family:var(--twf-mono); font-size:12px; }
.tad-muted, .tad small, .tad-row small { color:var(--twf-muted); font-size:12px; white-space:nowrap; }
.tad-sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
.tad-head { display:grid; gap:12px; padding:12px 14px 14px 20px; border-bottom:1px solid var(--twf-line); background:var(--twf-surface); }
.tad-pick { position:relative; display:inline-flex; align-items:center; border:1px solid var(--twf-line); border-radius:8px; min-width:0; color:var(--twf-text2); }
.tad-pick select { appearance:none; border:0; background:transparent; padding:5px 26px 5px 10px; font-weight:600; color:var(--twf-ink); max-width:260px; text-overflow:ellipsis; cursor:pointer; }
.tad-pick svg { position:absolute; right:8px; pointer-events:none; }
.tad-pick:hover { border-color:var(--twf-faint); }
.tad-icon { display:inline-grid; place-items:center; width:30px; height:30px; border:0; border-radius:7px; background:transparent; color:var(--twf-text2); }
.tad-icon:hover, .tad-icon[aria-pressed="true"] { background:var(--twf-soft); color:var(--twf-ink); }
.tad-icon.is-danger { color:var(--twf-red); }
.tad-pill { display:inline-flex; align-items:center; gap:5px; padding:2px 9px 2px 7px; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap;
  color:var(--tone); background:color-mix(in srgb, var(--tone) 9%, transparent); }
.tad-pill i { width:6px; height:6px; border-radius:50%; background:currentColor; }
.tad-pill.is-run i { animation:twf-pulse 1.6s ease-in-out infinite; }
.twf .is-done { --tone:var(--twf-green); } .twf .is-run { --tone:var(--twf-blue); } .twf .is-wait { --tone:var(--twf-muted); } .twf .is-bad { --tone:var(--twf-red); }
.tad-meter { display:inline-flex; gap:4px; }
.tad-meter .tad-bar { width:56px; height:5px; }
.tad-bar { display:block; height:3px; border-radius:3px; background:var(--twf-track); overflow:hidden; }
.tad-bar.is-tall { height:6px; }
.tad-bar i { display:block; height:100%; background:var(--tone); border-radius:inherit; transition:width .4s cubic-bezier(.2,.7,.3,1); }
.tad-tally { display:inline-flex; align-items:center; gap:6px; color:var(--twf-text2); white-space:nowrap; }
.tad-tally i { width:7px; height:7px; border-radius:50%; background:var(--tone); }
.tad-tally b { color:var(--twf-ink); font-weight:600; }
.tad-body { flex:1; min-height:0; position:relative; }
.tad-head > .tad-row { flex-wrap:wrap; }
.tad-icon { flex:none; }
.tad-canvas { position:absolute; inset:0; overflow:hidden; }
.tad-frame { position:absolute; inset:30px 0 0; }
.tad-frame iframe { width:100%; height:100%; border:0; display:block; background:transparent; }
.tad-wave { position:absolute; top:0; left:0; right:0; height:30px; padding:0 12px; display:flex; align-items:center; justify-content:space-between; gap:8px; border-bottom:1px dashed var(--twf-line); background:var(--twf-soft);
  font:500 10px/1 var(--twf-mono); letter-spacing:.06em; text-transform:uppercase; color:var(--twf-muted); }
.tad-wave span { text-transform:none; color:var(--twf-faint); letter-spacing:0; }
.tad-list { list-style:none; margin:0; padding:42px 14px 14px; display:grid; align-content:start; gap:10px; height:100%; overflow:auto; }
.tad-list button { width:100%; display:grid; gap:6px; text-align:left; padding:8px 11px; border:1px solid var(--twf-line); border-radius:8px; background:var(--twf-surface); box-shadow:0 1px 3px #0f172a12; }
.tad-list button[aria-pressed="true"] { border-color:var(--twf-blue); box-shadow:0 0 0 1px var(--twf-blue), 0 4px 12px #0f172a1f; }
.tad-list .tad-pill { padding:0; background:none; font-size:11px; }
.tad-detail { padding:18px 20px; display:flex; flex-direction:column; gap:20px; }
.tad-detail:has(.tad-item-detail) > * { width:min(100%,760px); }
.tad-item-detail { display:grid; gap:12px; }
.tad-item-detail table { width:100%; border-collapse:collapse; text-align:left; font-variant-numeric:tabular-nums; }
.tad-item-detail :is(th,td) { padding:6px 8px; border-bottom:1px solid var(--twf-line); }
.tad-item-detail thead { color:var(--twf-muted); background:var(--twf-soft); }
.tad-item-detail td.is-done,.tad-item-detail td.is-bad { color:var(--tone); }
.tad-item { width:100%; text-align:left; }
.tad-item:hover { border-color:var(--twf-blue); }
.tad-heading { display:grid; gap:8px; }
.tad-heading h2 { font-size:18px; font-weight:600; letter-spacing:-.01em; }
.tad-heading p { color:var(--twf-text2); font-size:12.5px; }
.tad-section { display:grid; gap:8px; }
.tad-section h3 { display:flex; gap:6px; font-size:10.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--twf-muted); }
.tad-section h3 span { color:var(--twf-faint); }
.tad-card { display:grid; gap:7px; padding:10px 12px; border:1px solid var(--twf-line); border-radius:10px; background:var(--twf-surface); }
.tad-card b, .tad-result b { font-weight:500; font-family:var(--twf-mono); font-size:12.5px; overflow:hidden; text-overflow:ellipsis; }
.tad-trail { display:flex; gap:3px; }
.tad-trail i { flex:1; height:4px; border-radius:2px; background:var(--twf-track); }
.tad-trail i.is-done { background:var(--twf-green); } .tad-trail i.is-run { background:var(--twf-blue); animation:twf-pulse 1.6s ease-in-out infinite; }
.tad-caption { color:var(--twf-text2) !important; white-space:normal !important; font-size:11.5px; line-height:16px; }
.tad-indent { padding-left:22px; }
.tad-glyph { display:inline-grid; place-items:center; flex:none; color:var(--tone); }
.tad-call { padding:2px 0; }
.tad-result { display:grid; gap:5px; }
.tad-chips { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding-left:22px; }
.tad-chip { font:500 11px/16px var(--twf-mono); padding:1px 6px; border-radius:5px; color:var(--twf-text2); background:var(--twf-soft); }
.tad-chip.is-done { color:var(--twf-green); background:color-mix(in srgb, var(--twf-green) 9%, transparent); }
.tad-chip.is-bad { color:var(--twf-red); background:color-mix(in srgb, var(--twf-red) 9%, transparent); }
.tad-error { color:var(--twf-red); font-size:12px; }
.tad-empty { flex:1; display:grid; place-content:center; justify-items:center; gap:12px; color:var(--twf-muted); padding:24px; text-align:center; }
.tad-detail .twf-card { margin:0; }
@media (prefers-reduced-motion: reduce) { .tad-pill.is-run i, .tad-trail i.is-run { animation:none; } .tad-bar i { transition:none; } }
@container (max-width: 520px) { .tad-head,.tad-detail { padding-inline:12px; } .tad-meter .tad-bar { width:26px; } .tad-pick select { max-width:42cqw; } }
@media (max-width: 760px) { .twf-body { grid-template-columns:1fr; overflow:auto; } .twf-col { overflow:visible; } .twf-col + .twf-col { border-left:0; border-top:1px solid var(--twf-line); } }
`;

    async function call(params, init) {
      const query = new URLSearchParams(params ?? {}).toString();
      const url = query ? `${ENDPOINT}?${query}` : ENDPOINT;
      const response = await fetch(url, { credentials: "same-origin", cache: "no-store", ...(init ?? {}) });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(result.error ?? `Autodev service returned ${response.status}`), { status: response.status });
      if (params?.run && !result?.run) throw new Error("Autodev did not return the requested run.");
      return result;
    }
    const post = (body) => call(null, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    function usePoll(load, deps) {
      const [state, setState] = useState({ value: null, error: "" });
      const [tick, setTick] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        let busy = false;
        const run = async () => {
          if (busy) return;
          busy = true;
          try {
            const value = await load(controller.signal);
            if (!controller.signal.aborted) setState({ value, error: "" });
          } catch (cause) {
            if (!controller.signal.aborted) setState((prev) => ({ value: prev.value, error: cause.message }));
          } finally { busy = false; }
        };
        void run();
        const timer = setInterval(() => { if (document.visibilityState === "visible") void run(); }, POLL_MS);
        return () => { controller.abort(); clearInterval(timer); };
      }, [...deps, tick]);
      return [state, () => setTick((n) => n + 1)];
    }

    const ago = (iso) => {
      if (!iso) return "";
      const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
      return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
    };
    const duration = (a, b) => {
      const s = Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000));
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    };
    const statusLabel = { running: "Running", completed: "Completed", cancelled: "Cancelled", error: "Failed", failed: "Failed" };

    function Dot({ status }) { return h("span", { className: `twf-dot is-${status}`, "aria-hidden": true }); }

    function Phases({ phases, current, seen }) {
      if (!phases || phases.length === 0) return null;
      const reached = new Set(seen);
      return h("div", { className: "twf-chips", "aria-label": "Phases" }, phases.map((phase) => {
        const title = typeof phase === "string" ? phase : phase.title;
        const cls = title === current ? "is-now" : reached.has(title) ? "is-done" : "";
        return h("span", { key: title, className: `twf-chip ${cls}`, title: phase.detail ?? "" }, title);
      }));
    }

    function StartCard({ workflow, providers, provider, sessionId, onStarted }) {
      const [open, setOpen] = useState(false);
      const [args, setArgs] = useState("{\n}");
      const [chosen, setChosen] = useState(provider);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const start = async () => {
        let parsed;
        try { parsed = args.trim() === "" ? undefined : JSON.parse(args); } catch (cause) { setError(`args is not JSON: ${cause.message}`); return; }
        setBusy(true); setError("");
        try {
          const result = await post({ action: "run", session: sessionId, args: parsed, provider: chosen });
          setOpen(false); onStarted(result.runId);
        } catch (cause) { setError(cause.message); } finally { setBusy(false); }
      };
      const runnable = !workflow.problem;
      return h("div", { className: "twf-card" },
        h("div", { className: "twf-row" },
          h("span", { className: "twf-name" }, workflow.name),
          h("span", { className: "twf-grow" }),
          runnable && h("button", { className: "twf-btn", "aria-expanded": open, onClick: () => setOpen(!open) }, open ? "Close" : "Start…")),
        workflow.description && h("p", { className: "twf-desc" }, workflow.description),
        workflow.phases && h(Phases, { phases: workflow.phases, seen: [] }),
        workflow.problem && h("p", { className: "twf-problem" }, workflow.problem),
        open && h("div", { className: "twf-form" },
          workflow.whenToUse && h("p", { className: "twf-meta" }, workflow.whenToUse),
          h("label", null, "args (JSON object: target, goal, oracle, compute, ...)", h("textarea", { value: args, spellCheck: false, onChange: (e) => setArgs(e.target.value) })),
          h("label", null, "Worker provider",
            h("select", { value: chosen, onChange: (e) => setChosen(e.target.value) },
              (providers.includes(provider) ? providers : [provider, ...providers]).map((name) => h("option", { key: name, value: name }, name)))),
          error && h("p", { className: "twf-error", role: "alert" }, error),
          h("div", { className: "twf-row" },
            h("button", { className: "twf-btn is-primary", disabled: busy || !sessionId, onClick: start }, busy ? "Starting…" : "Start run"),
            !sessionId && h("span", { className: "twf-meta" }, "Open a conversation first; the run belongs to it."))));
    }

    function Inspector({run,onCancelled,compact}) {
      const [error,setError]=useState("");
      const seen = run.lines.filter((l) => l.kind === "phase").map((l) => l.text);
      const cancel = async () => {
        setError("");
        try { await post({ action: "cancel", run: run.id }); onCancelled(); } catch (cause) { setError(cause.message); }
      };
      return h("div", null,
        h("div", { className: "twf-row" },
          h(Dot, { status: run.status }),
          h("h2", { className: "twf-name", style: { fontSize: 14 } }, run.name),
          h("span", { className: "twf-tag" }, statusLabel[run.status] ?? run.status),
          h("span", { className: "twf-grow" }),
          run.cancellable && run.status === "running" && h("button", { className: "twf-btn is-danger", onClick: cancel }, "Cancel run")),
        h("p", { className: "twf-desc" }, run.description),
        h("p", { className: "twf-meta twf-mono" }, `${run.id}${run.saved?.jobId ? ` · job ${run.saved.jobId}` : ""} · ${duration(run.startedAt, run.endedAt)}${run.saved ? ` · ${run.saved.provider} · ${run.saved.path}` : ""}`),
        error && h("p", { className: "twf-error", role: "alert" }, error),
        !compact && h(Phases, { phases: run.phases, current: run.status === "running" ? run.phase : undefined, seen }),
        h("div", { className: "twf-section" },
          h("h3", { className: "twf-eyebrow" }, `Agents · ${run.agents.length}`),
          run.agents.length === 0 ? h("p", { className: "twf-meta" }, "No agent started yet.") :
            h("table", { className: "twf-table" }, h("tbody", null, run.agents.map((a) => h("tr", { key: a.seq },
              h("td", null, `#${a.seq}`),
              h("td", null, h("div", { className: "twf-row" }, h(Dot, { status: a.outcome === "running" ? "running" : a.outcome }), h("span", { className: "twf-mono" }, a.label))),
              h("td", { className: "twf-meta" }, a.phase || "Unassigned"),
              h("td", { className: "twf-meta" }, a.outcome === "running" ? duration(a.startedAt) : `${a.outcome} · ${duration(a.startedAt, a.endedAt)}`)))))),
        h("div", { className: "twf-section" },
          h("h3", { className: "twf-eyebrow" }, "Narration"),
          run.lines.length === 0 ? h("p", { className: "twf-meta" }, "Nothing logged yet.") :
            h("div", { className: "twf-log" }, run.lines.map((l, i) => h("div", { key: i, className: l.kind === "phase" ? "is-phase" : "" }, l.kind === "phase" ? `▸ ${l.text}` : l.text)))),
        run.error && h("div", { className: "twf-section" }, h("h3", { className: "twf-eyebrow" }, "Error"), h("pre", { className: "twf-pre twf-error" }, run.error)),
        run.value !== undefined && h("div", { className: "twf-section" }, h("h3", { className: "twf-eyebrow" }, "Return value"), h("pre", { className: "twf-pre" }, JSON.stringify(run.value, null, 2))));
    }

    // ---- What the pane shows, computed from a run and its `progress` (packages/autodev/src/progress.ts) ----
    const STEPS = ["Research", "Implement", "Port", "Verify", "Optimize", "Simplify"];

    // One node per declared phase, in order. The graph is the same for the whole
    // run, so polling moves only the readouts and never lays the canvas out again.
    function phaseGraph(run) {
      const phases = run?.phases || [];
      return { task_configs: phases.map((p) => ({ id: p.title, type: "phase", label: p.title })),
        links: phases.slice(1).map((p, i) => ({ from: phases[i].title, to: p.title, kind: "control" })) };
    }
    const spanOf = (p) => p.startedAt ? duration(p.startedAt, p.endedAt) : null;
    // A phase's count in the current wave, named by what it counts.
    const counted = (p) => p && p.total > 0 && p.status !== "skipped"
      ? { current: p.current, total: p.total, unit: p.unit === "items" ? "items" : p.total === 1 ? "call" : "calls" } : undefined;

    // Molab's node readout for each phase: its status, elapsed time and, in the current wave, how far it is.
    function phaseReadouts(progress, selected) {
      return Object.fromEntries((progress?.phases || []).map((p) => [p.phase, { title: p.phase, status: p.status, selected: p.phase === selected,
        execution: { elapsed: spanOf(p), ...(counted(p) && { progress: counted(p) }) } }]));
    }

    // Each item's standing: the run's result once it ended, else its latest verdict.
    function standing(item) {
      if (item.final) return item.final;
      return { green: "landed", continuing: "continuing", blocked: "blocked" }[item.verdict] || "in progress";
    }
    // Every item once, at its latest wave: landed, blocked, or still in progress.
    function tally(progress) {
      const latest = new Map();
      for (const item of progress?.items || []) latest.set(item.slug, item);
      const counts = { landed: 0, progress: 0, blocked: 0 };
      for (const item of latest.values()) {
        const s = standing(item);
        counts[s === "landed" ? "landed" : s === "blocked" ? "blocked" : "progress"]++;
      }
      return counts;
    }
    // One share per wave: earlier waves full, the current one by its phases done, later ones empty.
    function waveMeter(progress) {
      const wave = progress?.wave || 0;
      const count = Math.max(progress?.maxWaves || 0, wave);
      const own = (progress?.phases || []).filter((p) => p.wave === wave && wave > 0);
      const done = own.length ? own.filter((p) => p.status === "completed").length / own.length : 0;
      return Array.from({ length: count }, (_, i) => (i + 1 < wave ? 1 : i + 1 === wave ? done : 0));
    }
    // Where an item stands on the six item steps: through, running now, or not reached.
    function trailOf(item, progress, agents) {
      const live = new Set(agents.filter((a) => a.outcome === "running").map((a) => a.seq));
      return STEPS.map((step) => item.through.includes(step) ? "done"
        : progress.calls.some((c) => c.item === item.slug && c.wave === item.wave && c.phase === step && live.has(c.seq)) ? "run" : "wait");
    }
    // A measured speed against what its backend needed over the oracle: met, missed, or no target.
    function speedChips(item) {
      return item.speeds.map((s) => {
        const need = s.than === "oracle" ? item.needs[s.backend] : undefined;
        return { label: `${s.backend} ${s.ratio.toFixed(2)}×${s.than === "cpu" ? " vs cpu" : ""}`, ok: need === undefined ? null : s.ratio >= need };
      });
    }

    // ---- The pane ----
    const STATUS_WORD = { running: "Running", completed: "Completed", cancelled: "Cancelled", error: "Failed", failed: "Failed", pending: "Pending", skipped: "Skipped" };
    const TONE = { running: "run", completed: "done", succeeded: "done", landed: "done", green: "done", failed: "bad", error: "bad", blocked: "bad", cancelled: "wait", pending: "wait", skipped: "wait", continuing: "run", "in progress": "run", unfinished: "wait" };
    const GLYPH = { done: "M5 12l5 5 9-10", run: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5", wait: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18", bad: "M6 6l12 12M18 6L6 18" };
    const svg = (d, size = 16, width = 1.7) => h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: width, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d }));
    const Glyph = ({ state }) => h("span", { className: `tad-glyph is-${TONE[state] || "wait"}` }, svg(GLYPH[TONE[state] || "wait"], 14, 2.2));
    const Pill = ({ status }) => h("span", { className: `tad-pill is-${TONE[status] || "wait"}` }, h("i"), STATUS_WORD[status] || status);
    const Bar = ({ value, tone = "run", tall }) => h("span", { className: `tad-bar is-${tone}${tall ? " is-tall" : ""}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(100 * value) }, h("i", { style: { width: `${Math.round(100 * value)}%` } }));
    const IconButton = ({ d, label, onClick, danger, pressed }) => h("button", { type: "button", className: `tad-icon${danger ? " is-danger" : ""}`, title: label, "aria-label": label, "aria-pressed": pressed, onClick }, svg(d, 17));
    const ICON = { close: "M6 6l12 12M6 18 18 6", expand: "M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7", restore: "M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6", aside: "M3 4h18v16H3zM14 4v16", back: "M19 12H5m7-7-7 7 7 7", logs: "M4 5h16v14H4zM8 10l3 2-3 2M13 14h3", stop: "M8 8h8v8H8z", add: "M12 6v12M6 12h12" };

    function ItemCard({ item, progress, agents, onClick }) {
      const trail = trailOf(item, progress, agents);
      const live = agents.filter((a) => a.outcome === "running");
      const now = progress.calls.filter((c) => c.item === item.slug && c.wave === item.wave).map((c) => live.find((a) => a.seq === c.seq)).find(Boolean);
      const next = STEPS.find((step) => !item.through.includes(step));
      const caption = item.verdict ? `${standing(item)}${item.note ? `: ${item.note}` : ""}` : now ? `Now ${now.label} · ${duration(now.startedAt)}` : next ? `Waiting for ${next.toLowerCase()}` : "Through every step";
      return h("button", { className: "tad-card tad-item", type: "button", onClick },
        h("div", { className: "tad-row" }, h(Glyph, { state: item.verdict ? standing(item) : item.through.length ? "completed" : now ? "running" : "pending" }),
          h("b", { className: "tad-mono" }, item.slug), h("span", { className: "tad-grow" }), item.continued && h("small", null, "continued")),
        h("div", { className: "tad-trail", "aria-label": STEPS.map((s, i) => `${s} ${trail[i]}`).join(", ") }, trail.map((t, i) => h("i", { key: i, className: `is-${t}`, title: `${STEPS[i]} · ${t === "done" ? "through" : t === "run" ? "running" : "not reached"}` }))),
        h("small", { className: "tad-caption" }, caption));
    }

    function Results({ progress }) {
      const wave = progress.items.filter((i) => i.wave < progress.wave).reduce((m, i) => Math.max(m, i.wave), 0);
      const items = progress.items.filter((i) => i.wave === wave && (i.verdict || i.final));
      if (!items.length) return null;
      return h("section", { className: "tad-section" }, h("h3", null, `Wave ${wave} results`),
        items.map((i) => h("div", { key: i.slug, className: "tad-result" },
          h("div", { className: "tad-row" }, h(Glyph, { state: standing(i) }), h("b", { className: "tad-mono" }, i.slug), h("span", { className: "tad-grow" }),
            h("small", null, standing(i) + (i.attempt ? ` · attempt ${i.attempt}` : ""))),
          speedChips(i).length > 0 ? h("div", { className: "tad-chips" }, speedChips(i).map((c) => h("span", { key: c.label, className: `tad-chip${c.ok === true ? " is-done" : c.ok === false ? " is-bad" : ""}` }, c.label)),
            Object.keys(i.needs).length > 0 && h("small", null, "needs " + Object.entries(i.needs).map(([b, x]) => `${b} ${x}×`).join(", ")))
            : i.note && h("small", { className: "tad-caption tad-indent" }, i.note))));
    }

    function PhaseDetail({ run, phase, itemSlug, selectItem }) {
      const progress = run.progress;
      const info = progress.phases.find((p) => p.phase === phase);
      const agents = new Map(run.agents.map((a) => [a.seq, a]));
      const calls = progress.calls.filter((c) => c.phase === phase && agents.has(c.seq) && (info?.wave === 0 || c.wave === progress.wave)).sort((a, b) => b.seq - a.seq);
      const items = progress.items.filter((i) => i.wave === progress.wave);
      const item = items.find((i) => i.slug === itemSlug);
      const shownCalls = item ? calls.filter((c) => c.item === item.slug) : calls;
      const count = counted(info);
      const trail = item ? trailOf(item, progress, run.agents) : [];
      return h(React.Fragment, null,
        h("div", { className: "tad-heading" },
          h("div", { className: "tad-row" }, h("h2", null, item?.slug || phase), info && h(Pill, { status: info.status }), h("span", { className: "tad-grow" }), count && h("span", { className: "tad-mono tad-muted" }, `${Math.floor(100 * count.current / count.total)}%`)),
          h("p", null, [info?.wave ? `Wave ${info.wave}` : "Once per run", count && `${count.current} of ${count.total} ${count.unit} through`, info && spanOf(info)].filter(Boolean).join(" · ")),
          count && h(Bar, { value: count.current / count.total, tone: info.status === "completed" ? "done" : "run", tall: true }),
          run.phases.find((p) => p.title === phase)?.detail && h("p", null, run.phases.find((p) => p.title === phase).detail)),
        run.error && h("p", { className: "tad-error", role: "alert" }, run.error),
        item && h("div", { className: "tad-item-detail" },
          h("p", null, item.note || standing(item)),
          item.speeds.length > 0 && h("table", { "aria-label": "Speed measurements" },
            h("thead", null, h("tr", null, ["Backend", "Measured", "Required", "Gate"].map((label) => h("th", { key: label, scope: "col" }, label)))),
            h("tbody", null, item.speeds.map((speed, index) => {
              const target = speed.than === "oracle" ? item.needs[speed.backend] : undefined;
              const met = target !== undefined && speed.ratio >= target;
              return h("tr", { key: index }, h("th", { scope: "row" }, speed.backend),
                h("td", null, `${speed.ratio.toFixed(2)}× vs ${speed.than}`),
                h("td", null, target === undefined ? "—" : `${target}×`),
                h("td", { className: target === undefined ? undefined : met ? "is-done" : "is-bad" },
                  target === undefined ? "—" : met ? "Met" : "Below target"));
            }))),
          h("section", { className: "tad-section", "aria-label": "Item steps" },
            STEPS.map((step, index) => {
              const status = { done: "completed", run: "running", wait: "pending" }[trail[index]];
              return h("div", { className: "tad-row", key: step }, h(Glyph, { state: status }), step,
                h("span", { className: "tad-grow" }), h("small", null, STATUS_WORD[status]));
            }))),
        !item && items.length > 0 && h("section", { className: "tad-section" }, h("h3", null, "Items", h("span", null, items.length)),
          items.map((item) => h(ItemCard, { key: item.slug, item, progress, agents: run.agents, onClick: () => selectItem(item.slug) }))),
        h("section", { className: "tad-section" }, h("h3", null, `Calls in ${phase}`, h("span", null, shownCalls.length)),
          shownCalls.length === 0 ? h("small", { className: "tad-caption" }, "No agent call yet.") :
            shownCalls.map((c) => { const a = agents.get(c.seq); return h("div", { key: c.seq, className: "tad-row tad-call" },
              h(Glyph, { state: a.outcome }), h("span", { className: "tad-mono" }, a.label), h("span", { className: "tad-grow" }),
              h("small", null, `#${a.seq} · ${a.outcome === "running" ? duration(a.startedAt) : duration(a.startedAt, a.endedAt)}`)); })),
        h(Results, { progress }));
    }

    function AutodevPanel({ useSessions, showConversation }) {
      const sessionId = useSessions((list) => Object.values(list.byId).find((s) => s.retainedBy?.mainView > 0)?.id);
      return h(AutodevTab, { sessionId, back: showConversation, full: true });
    }

    function AutodevTab({ sessionId, useProjection, useTabInfo, renderSlot, toggleScreen, back, full = false }) {
      const tasks = useProjection?.("tackTasks");
      const covered = useTabInfo?.().sidebar.fullscreen ?? false;
      const [state, refresh] = usePoll((signal) => call(!full && sessionId ? { session: sessionId } : {}, { signal }), [sessionId, full]);
      useEffect(() => { refresh(); }, [tasks]);
      const [selected, setSelected] = useState(null);
      const runs = state.value?.runs ?? [];
      const current = runs.find((r) => r.id === selected) ?? runs.find((r) => r.status === "running") ?? runs[0];
      return h("div", { className: "twf" }, h("style", null, CSS),
        h(RunDetail, { key: current?.id || "empty", runId: current?.id, data: state.value, runs, error: state.error, refresh, select: setSelected, sessionId, back, covered, toggleScreen }),
        covered && renderSlot && h("div", { className: "tack-chat" }, renderSlot(CHAT_SLOT, {})));
    }

    function RunDetail(props) {
      const { runId } = props;
      const [state] = usePoll((signal) => runId ? call({ run: runId }, { signal }).then((r) => r.run) : Promise.resolve(null), [runId]);
      return h(AutodevPane, { ...props, run: runId ? state.value : null, error: state.error || props.error });
    }

    function AutodevPane({ run, runId, runs, error, refresh, select, sessionId, back, data, covered, toggleScreen }) {
      const [focus, setFocus] = useState(null);
      const [side, show] = useState(null);
      const [wide, setWide] = useState(false);
      const [item, selectItem] = useState(null);
      const close = () => {
        if (wide) setWide(false);
        else if (item) selectItem(null);
        else show(null);
      };
      const [failure, fail] = useState("");
      const progress = run?.progress;
      const phases = progress?.phases || [];
      const phase = phases.some((p) => p.phase === focus) ? focus : run?.phase && phases.some((p) => p.phase === run.phase) ? run.phase : phases.find((p) => p.status === "running")?.phase ?? phases[0]?.phase;
      const graph = React.useMemo(() => phaseGraph(run), [run?.id, (run?.phases || []).map((p) => p.title).join("\n")]);
      const open = (id) => { setFocus(id); selectItem(null); show("phase"); };
      const counts = tally(progress);
      const cancel = async () => { fail(""); try { await post({ action: "cancel", run: run.id }); refresh(); } catch (cause) { fail(`Cancel failed: ${cause.message}`); } };
      const loc = (r) => r.journal ? `${r.journal.workspace} / ${r.journal.run}` : r.id.slice(0, 8);
      const starting = side === "start" && data?.autodev;
      const firstWave = phases.find((p) => p.phase !== "Bootstrap" && p.wave > 0);
      const lastWave = [...phases].reverse().find((p) => p.wave > 0);
      return h("section", { className: "tad", "aria-label": "Autodev", onKeyDown: (event) => {
        if (event.key === "Escape" && side && !event.target.matches("input,textarea,select,[contenteditable=true]")) {
          event.stopPropagation();
          close();
        }
      } },
        h("header", { className: "tad-head" },
          h("div", { className: "tad-row" },
            back && h(IconButton, { d: ICON.back, label: "Back to conversation", onClick: back }),
            runs.length > 0 && h("label", { className: "tad-pick" }, h("span", { className: "tad-sr" }, "Run"),
              h("select", { value: runId ?? "", onChange: (e) => select(e.target.value) },
                runs.map((r) => h("option", { key: r.id, value: r.id }, r.id === runId ? loc(run || r) : `${loc(r)} · ${STATUS_WORD[r.status] || r.status}`))),
              svg("M6 9l6 6 6-6", 14)),
            run && h(Pill, { status: run.status }),
            run && h("small", { className: "tad-muted" }, [duration(run.startedAt, run.endedAt), `${run.agents.length} calls`, run.saved?.provider].filter(Boolean).join(" · ")),
            h("span", { className: "tad-grow" }),
            phase && h("button", { type: "button", className: "twf-btn", onClick: () => open(phase) }, "Inspect phase"),
            toggleScreen && h(IconButton, { d: covered ? ICON.aside : ICON.expand, label: covered ? "Back beside the chat" : "Full screen with chat", onClick: toggleScreen }),
            run && h(IconButton, { d: ICON.logs, label: "Run logs", onClick: () => show(side === "logs" ? null : "logs"), pressed: side === "logs" }),
            run?.cancellable && run.status === "running" && h(IconButton, { d: ICON.stop, label: "Cancel run", onClick: cancel, danger: true }),
            data?.autodev && h(IconButton, { d: ICON.add, label: "Start a run", onClick: () => show(side === "start" ? null : "start"), pressed: side === "start" })),
          progress && h("div", { className: "tad-row" },
            h("b", null, progress.wave ? `Wave ${progress.wave}${progress.maxWaves ? ` of ${progress.maxWaves}` : ""}` : "Setting up"),
            h("span", { className: "tad-meter", "aria-hidden": true }, waveMeter(progress).map((v, i) => h(Bar, { key: i, value: v, tone: v === 1 ? "done" : "run" }))),
            h("span", { className: "tad-grow" }),
            [["landed", "done"], ["progress", "run", "in progress"], ["blocked", "bad"]].map(([k, t, w]) => h("span", { key: k, className: `tad-tally is-${t}` }, h("i"), h("b", null, counts[k]), w || k))),
          (error || failure) && h("p", { className: "tad-error", role: "alert" }, failure || error)),
        !run && !starting ? h("div", { className: "tad-empty", role: "status" },
          !data || runId ? "Loading…" : "No Autodev run in this session yet.",
          data?.autodev && !runId && h("button", { type: "button", className: "twf-btn is-primary", onClick: () => show("start") }, "Start a run")) :
        h("div", { className: "tad-body" },
          run && h("div", { className: "tad-canvas tack-canvas" },
            progress?.wave > 0 && firstWave && h("div", { className: "tad-wave" }, h("b", null, `Wave ${progress.wave}`), h("span", null, `${firstWave.phase.toLowerCase()} → ${lastWave.phase.toLowerCase()}`)),
            viewerSource ? h("div", { className: "tad-frame" }, h(Viewer, { title: "Autodev phases", graph, readouts: phaseReadouts(progress, phase), focus: side === "phase" ? phase : undefined, open }))
              : h("ol", { className: "tad-list" }, phases.map((p) => h("li", { key: p.phase },
                h("button", { type: "button", "aria-pressed": p.phase === phase, onClick: () => open(p.phase) },
                  h("span", { className: "tad-row" }, h("b", null, p.phase), h(Pill, { status: p.status }), h("span", { className: "tad-grow" }), counted(p) && h("small", { className: "tad-mono" }, `${Math.floor(100 * p.current / p.total)}%`)),
                  counted(p) && h(Bar, { value: p.current / p.total, tone: p.status === "completed" ? "done" : "run" }),
                  h("small", null, [counted(p) && `${p.current} / ${p.total} ${counted(p).unit}`, spanOf(p)].filter(Boolean).join(" · ") || STATUS_WORD[p.status])))))),
          side && h("aside", { className: "tack-detail", "data-full": wide || undefined, "aria-label": side === "logs" ? "Run logs" : side === "start" ? "Start a run" : `${phase} details` },
            h("header", null,
              side === "phase" && item && h(IconButton, { d: ICON.back, label: "Back to phase", onClick: () => selectItem(null) }),
              h("b", null, side === "logs" ? "Run logs" : side === "start" ? "Start a run" : item ? phase + " / " + item : phase),
              h(IconButton, { d: wide ? ICON.restore : ICON.expand, label: wide ? "Restore card" : "Expand details", onClick: () => setWide(!wide) }),
              h(IconButton, { d: ICON.close, label: "Close details", onClick: () => { setWide(false); selectItem(null); show(null); } })),
            h("div", { className: "tad-detail tack-detail-body" },
            starting ? h(StartCard, { workflow: data.autodev, providers: data.providers ?? [], provider: data.provider, sessionId, onStarted: (id) => { show("phase"); select(id); refresh(); } }) :
            side === "logs" ? h(Inspector, { run, onCancelled: refresh, compact: true }) :
            progress && phase ? h(PhaseDetail, { run, phase, itemSlug: item, selectItem }) : h("p", { className: "tad-caption" }, "Waiting for the run to report.")))));
    }

    function AutodevIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("rect", { x: 3, y: 4, width: 6, height: 5, rx: 1.2 }),
        h("rect", { x: 15, y: 4, width: 6, height: 5, rx: 1.2 }),
        h("rect", { x: 9, y: 15, width: 6, height: 5, rx: 1.2 }),
        h("path", { d: "M6 9v2.5a1.5 1.5 0 0 0 1.5 1.5h9a1.5 1.5 0 0 0 1.5-1.5V9M12 13v2" }));
    }

    function AutodevMain({ renderSlot }) { return renderSlot(PANEL_SLOT, {}); }

    return {
      inject: ["slots", "layout", "sidebarRight", "sidebarRightTabs"],
      apply(ctx) {
        if (location.hash === "#autodev") setTimeout(()=>ctx.layout.selectPanel("tack-autodev"),0);
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: "@tack/autodev", kind: "autodev", priority: "extension", title: () => "Autodev",
          guide: [{ id: "autodev", order: 40, title: () => "Autodev", description: () => "This session's runs: waves, phases and items", icon: AutodevIcon }] }), "tack-autodev: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: "@tack/autodev",
          children: { [CHAT_SLOT]: { kind: "single", scope: "session" } },
          inject: () => ({ toggleScreen: (event) => togglePluginFullscreen(ctx.sidebarRight, event) }) }, AutodevTab));
        ctx.slots.inject(CHAT_SLOT, () => ctx.slots.register({ name: CHAT_SLOT }, (props) => h(ChatDock, props)));
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "tack-autodev", children: { [PANEL_SLOT]: { kind: "single", scope: "session-maybe" } } }, AutodevMain));
        ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register({ name: PANEL_SLOT, inject: () => ({ showConversation: () => ctx.layout.selectPanel(null) }) }, AutodevPanel));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "tack-autodev", label: "Autodev", order: 12 }, AutodevIcon));
      },
    };
  },
});
