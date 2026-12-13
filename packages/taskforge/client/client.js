/* Taskforge tab: the batch items a session owns, read from tack web. DSH supplies React; no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/taskforge",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useCallback, useEffect, useState } = React;
    /* Plugin viewer */
    const ENDPOINT = "api/tack/taskforge";
    const TAB_ID = "@tack/taskforge";
    const LIVE = new Set(["pending", "running", "waiting-jobs", "idle"]);
    const LABEL = { pending: "pending", running: "working", "waiting-jobs": "waiting for jobs", "needs-user": "needs you", idle: "idle", stalled: "stalled", failed: "failed", done: "done" };

    const CSS = `
.ttf { --ttf-line:#dcdcd3; --ttf-muted:#666a72; --ttf-soft:#efefe9; --ttf-blue:#1f4fd8; --ttf-green:#17795a; --ttf-amber:#a3620c; --ttf-red:#b3372f;
  --ttf-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace; height:100%; overflow:auto; padding:12px 14px; font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .ttf { --ttf-line:#30333a; --ttf-muted:#9a9ea7; --ttf-soft:#22252b; --ttf-blue:#7f9cff; --ttf-green:#4cc29a; --ttf-amber:#e0a246; --ttf-red:#ef7d74; } }
html.dark .ttf, html[data-theme="dark"] .ttf { --ttf-line:#30333a; --ttf-muted:#9a9ea7; --ttf-soft:#22252b; --ttf-blue:#7f9cff; --ttf-green:#4cc29a; --ttf-amber:#e0a246; --ttf-red:#ef7d74; }
.ttf * { box-sizing:border-box; }
.ttf h2 { margin:0 0 10px; font-size:13px; font-weight:650; }
.ttf-meta { color:var(--ttf-muted); font-size:12px; }
.ttf-mono { font-family:var(--ttf-mono); font-size:11.5px; overflow-wrap:anywhere; }
.ttf-card { border:1px solid var(--ttf-line); border-radius:9px; padding:10px 12px; margin-bottom:10px; }
.ttf-row { display:flex; align-items:center; gap:8px; min-width:0; }
.ttf-grow { flex:1; }
.ttf-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ttf-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--ttf-muted); }
.ttf-dot.is-running, .ttf-dot.is-waiting-jobs, .ttf-dot.is-pending { background:var(--ttf-blue); animation:ttf-pulse 1.6s ease-in-out infinite; }
.ttf-dot.is-done { background:var(--ttf-green); }
.ttf-dot.is-failed, .ttf-dot.is-stalled { background:var(--ttf-red); }
.ttf-dot.is-needs-user, .ttf-dot.is-idle { background:var(--ttf-amber); }
@keyframes ttf-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .ttf-dot { animation:none !important; } }
.ttf-note { margin-top:6px; padding:6px 9px; border-radius:7px; background:var(--ttf-soft); }
.ttf-answer { margin:6px 0 0; max-height:220px; overflow:auto; background:var(--ttf-soft); border-radius:7px; padding:7px 9px; white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; }
.ttf-btn { border:1px solid var(--ttf-line); background:transparent; color:inherit; border-radius:6px; padding:2px 9px; font:inherit; font-size:12px; cursor:pointer; }
.ttf-btn.is-danger { color:var(--ttf-red); }
.ttf-btn:disabled { opacity:.5; cursor:default; }
.ttf-reply { display:flex; flex-direction:column; gap:6px; margin-top:8px; }
.ttf-reply textarea, .ttf-reply input { font:inherit; font-size:12.5px; border:1px solid var(--ttf-line); border-radius:7px; padding:6px 8px; background:transparent; color:inherit; }
.ttf-error { color:var(--ttf-red); }
`;

    async function call(path, init) {
      const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...(init ?? {}) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? `taskforge service returned ${response.status}`);
      return body;
    }
    const post = (body) => call(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    function Item({ entry, onChanged }) {
      const { item, batch, dir, running } = entry;
      const [text, setText] = useState("");
      const [decision, setDecision] = useState("");
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const act = async (body) => {
        setBusy(true); setError("");
        try { await post(body); onChanged(); return true; } catch (cause) { setError(cause.message); return false; } finally { setBusy(false); }
      };
      const send = async () => { if (text.trim() !== "" && (await act({ action: "reply", dir, item: item.id, text: text.trim(), ...(decision.trim() !== "" && { decision: decision.trim() }) }))) { setText(""); setDecision(""); } };
      return h("div", { className: "ttf-card" },
        h("div", { className: "ttf-row" },
          h("span", { className: `ttf-dot is-${item.status}`, "aria-hidden": true }),
          h("span", { className: "ttf-name" }, `${batch} / ${item.id}`),
          h("span", { className: "ttf-grow" }),
          h("span", { className: "ttf-meta" }, `${LABEL[item.status] ?? item.status} · ${item.turns} turn${item.turns === 1 ? "" : "s"}${item.signal ? ` · ${item.signal}` : ""}`)),
        item.task && h("div", { className: "ttf-meta ttf-mono" }, item.task),
        h("div", { className: "ttf-meta" }, `delivery ${item.delivery}${running ? "" : " · batch not running"}`),
        item.note && h("div", { className: "ttf-note" }, item.note),
        item.lastTurn && h("div", { className: "ttf-meta", style: { marginTop: 6 } }, `last turn ${item.lastTurn.at.replace("T", " ").slice(0, 19)} · ${item.lastTurn.status}${item.lastTurn.error ? ` · ${item.lastTurn.error}` : ""}`),
        item.lastTurn?.answer && h("pre", { className: "ttf-answer" }, item.lastTurn.answer),
        error && h("p", { className: "ttf-error", role: "alert" }, error),
        h("div", { className: "ttf-reply" },
          h("textarea", { rows: 2, value: text, placeholder: item.status === "needs-user" ? "Your answer to the controller" : "A message to the controller", "aria-label": "Reply", onChange: (event) => setText(event.target.value) }),
          h("div", { className: "ttf-row" },
            h("input", { value: decision, placeholder: "decision id (optional)", "aria-label": "Decision id", onChange: (event) => setDecision(event.target.value), style: { width: 170 } }),
            h("span", { className: "ttf-grow" }),
            LIVE.has(item.status) && h("button", { className: "ttf-btn is-danger", disabled: busy, onClick: () => void act({ action: "cancel", dir, item: item.id }) }, "Cancel item"),
            h("button", { className: "ttf-btn", disabled: busy || text.trim() === "", onClick: () => void send() }, "Send"))));
    }

    function TaskforgeTab({ sessionId, useProjection, full, back }) {
      const tasks = useProjection ? useProjection("tackTasks") : undefined;
      const [items, setItems] = useState(null);
      const [error, setError] = useState("");
      const load = useCallback(async () => {
        if (!full && !sessionId) return;
        try {
          const data=await call(full ? ENDPOINT : ENDPOINT+"?"+new URLSearchParams({session:sessionId}));
          setItems(full?data.batches.flatMap(b=>b.items.map(item=>({batch:b.name,dir:b.dir,running:b.running,item}))):data.items);
          setError("");
        } catch (cause) { setError(cause.message); }
      }, [sessionId,full]);
      useEffect(() => { void load(); }, [load, tasks]);
      const live = (items ?? []).some((entry) => LIVE.has(entry.item.status));
      useEffect(() => {
        const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, live ? 5000 : 30000);
        return () => clearInterval(timer);
      }, [live, load]);
      const [chosen,choose]=useState("");
      const records=(items||[]).map(e=>({...e,id:JSON.stringify([e.dir,e.item.id]),label:e.batch+"  ›  item="+e.item.id}));
      const row=records.find(e=>e.id===chosen)||records.find(e=>LIVE.has(e.item.status))||records[0];
      const request=useJournal(row && ENDPOINT+"?"+new URLSearchParams({journal:"1",dir:row.dir,item:row.item.id}),items);
      const journal=request.data?.journal;
      return h("div",{className:"ttf",style:{padding:0,width:"100%"}},h("style",null,CSS),
        h(WorkflowView,{key:row?.id,title:"Taskforge",back,journal,
          crumb:picker("Batch item",records,row?.id,choose),meta:journal?.execution || "Batch workflow",
          empty:error||request.error||(!items?"Loading…":!row?h(React.Fragment,null,h("b",null,"No batch items"),full?"Start a batch with tack taskforge batch run <manifest.json>.":"No item belongs to this session."):"No journal recorded for this item."),
          actions:tool("refresh","Refresh",load),
          summary:row && summaryLine(row.item.id,row.item.note||row.item.lastTurn?.error||row.item.signal,[row.item.status,row.item.delivery].join("  /  ")),
          details:row && h(Item,{entry:row,onChanged:load})}));
    }

    function Panel({back}) { return h(TaskforgeTab,{back,full:true}); }
    function Icon() {
      return h("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.7,strokeLinejoin:"round"},
        h("path",{d:"M4 4h16v16H4zM8 9l2 2 5-5M8 15h8"}));
    }
    return {
      inject: ["slots", "layout", "sidebarRightTabs"],
      apply(ctx) {
        const slot="tack.taskforge.panel",key="tack-taskforge";
        ctx.slots.inject("main",()=>ctx.slots.register({name:"main",key,children:{[slot]:{kind:"single",scope:"session-maybe"}}},({renderSlot})=>renderSlot(slot,{})));
        ctx.slots.inject(slot,()=>ctx.slots.register({name:slot,inject:()=>({back:()=>ctx.layout.selectPanel(null)})},Panel));
        ctx.slots.inject("sidebar.panellist",()=>ctx.slots.register({name:"sidebar.panellist",id:key,label:"Taskforge",order:14},Icon));
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: "taskforge", priority: "extension", title: () => "Taskforge" }), "tack-taskforge: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, TaskforgeTab));
      },
    };
  },
});
