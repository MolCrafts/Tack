/* Compute tab: one session's compute jobs, read from the ledger in tack web. DSH supplies React; no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/compute",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState, useCallback } = React;
    /* Plugin viewer */
    const ENDPOINT = "api/tack/compute";
    const TAB_ID = "@tack/compute";
    const KIND = "compute";
    const TERMINAL = new Set(["completed", "failed", "cancelled", "lost"]);

    const CSS = `
.tcp { --tcp-line:#dcdcd3; --tcp-muted:#666a72; --tcp-soft:#efefe9; --tcp-blue:#1f4fd8; --tcp-green:#17795a; --tcp-amber:#a3620c; --tcp-red:#b3372f;
  --tcp-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace; height:100%; overflow:auto; padding:12px 14px; font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .tcp { --tcp-line:#30333a; --tcp-muted:#9a9ea7; --tcp-soft:#22252b; --tcp-blue:#7f9cff; --tcp-green:#4cc29a; --tcp-amber:#e0a246; --tcp-red:#ef7d74; } }
html.dark .tcp, html[data-theme="dark"] .tcp { --tcp-line:#30333a; --tcp-muted:#9a9ea7; --tcp-soft:#22252b; --tcp-blue:#7f9cff; --tcp-green:#4cc29a; --tcp-amber:#e0a246; --tcp-red:#ef7d74; }
.tcp * { box-sizing:border-box; }
.tcp-head { display:flex; align-items:center; gap:8px; margin-bottom:10px; }
.tcp-head h2 { margin:0; font-size:13px; font-weight:650; }
.tcp-meta { color:var(--tcp-muted); font-size:12px; }
.tcp-job { border:1px solid var(--tcp-line); border-radius:9px; padding:9px 11px; margin-bottom:8px; }
.tcp-row { display:flex; align-items:center; gap:8px; min-width:0; }
.tcp-grow { flex:1; }
.tcp-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tcp-mono { font-family:var(--tcp-mono); font-size:11.5px; overflow-wrap:anywhere; }
.tcp-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--tcp-muted); }
.tcp-dot.is-running, .tcp-dot.is-queued, .tcp-dot.is-submitting { background:var(--tcp-blue); animation:tcp-pulse 1.6s ease-in-out infinite; }
.tcp-dot.is-completed { background:var(--tcp-green); }
.tcp-dot.is-failed, .tcp-dot.is-lost { background:var(--tcp-red); }
.tcp-dot.is-cancelled { background:var(--tcp-amber); }
@keyframes tcp-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .tcp-dot { animation:none !important; } }
.tcp-btn { border:1px solid var(--tcp-line); background:transparent; color:inherit; border-radius:6px; padding:2px 9px; font:inherit; font-size:12px; cursor:pointer; }
.tcp-btn.is-danger { color:var(--tcp-red); }
.tcp-pre { margin:6px 0 0; max-height:240px; overflow:auto; background:var(--tcp-soft); border-radius:7px; padding:7px 9px; font-family:var(--tcp-mono); font-size:11.5px; white-space:pre-wrap; overflow-wrap:anywhere; }
.tcp-error { color:var(--tcp-red); }
`;

    async function call(path, init) {
      const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...(init ?? {}) });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error ?? `compute service returned ${response.status}`);
      return body;
    }
    const post = (body) => call(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const duration = (a, b) => {
      const s = Math.max(0, Math.round(((b ? Date.parse(b) : Date.now()) - Date.parse(a)) / 1000));
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    };
    const resultsDir = (job) => (job.ref && job.ref.run_id ? `${job.projectRoot}/.molq/jobs/${job.ref.run_id}` : job.projectRoot);

    function resources(job) {
      const r=job.spec?.resources || {};
      return [
        r.nodes && r.nodes+" node"+(r.nodes===1?"":"s"),
        r.cpus_per_task && r.cpus_per_task+" CPU / task",
        ...(Array.isArray(r.accelerators)?r.accelerators.map(a=>a.quantity+" "+String(a.kind).toUpperCase()+(a.scope==="per_node"?" / node":"")):[]),
        Number(r.memory_bytes)>0 && (Number(r.memory_bytes)/2**30).toFixed(1)+" GiB",
        r.time_limit_seconds && Math.round(r.time_limit_seconds/60)+" min limit",
      ].filter(Boolean).join("  ·  ");
    }

    function Job({ job, onChanged }) {
      const [logs, setLogs] = useState(null);
      const [error, setError] = useState("");
      const live = !TERMINAL.has(job.state);
      const act = async (body, then) => { setError(""); try { then(await post(body)); } catch (cause) { setError(cause.message); } };
      return h("div", { className: "tcp-job" },
        h("div", { className: "tcp-row" },
          h("span", { className: `tcp-dot is-${job.state}`, "aria-hidden": true }),
          h("span", { className: "tcp-name", title: job.label }, job.label),
          h("span", { className: "tcp-grow" }),
          h("span", { className: "tcp-meta" }, `${job.state} · ${duration(job.submittedAt, job.endedAt)}`)),
        h("div", { className: "tcp-meta tcp-mono" }, `${job.id} · ${job.cluster}${job.rawState ? ` · ${job.rawState}` : ""} · ${job.plugin}`),
        h("div", { className: "tcp-meta tcp-mono", title: "molq stages the job's output back here" }, resultsDir(job)),
        job.error && h("div", { className: "tcp-error tcp-mono" }, job.error),
        h("p",null,resources(job)),
        job.ref?.native_id && h("p",null,"Scheduler job · ",String(job.ref.native_id)),
        job.diagnostic && TERMINAL.has(job.state) && job.state !== "completed" && h("details",null,h("summary",null,"Scheduler diagnostic"),h("pre",null,JSON.stringify(job.diagnostic,null,2))),
        error && h("div", { className: "tcp-error", role: "alert" }, error),
        h("div", { className: "tcp-row", style: { marginTop: 6 } },
          h("button", { className: "tcp-btn", onClick: () => (logs === null ? act({ action: "logs", job: job.id }, (r) => setLogs(r.text)) : setLogs(null)) }, logs === null ? "Output" : "Hide output"),
          live && h("button", { className: "tcp-btn is-danger", onClick: () => act({ action: "cancel", job: job.id }, onChanged) }, "Cancel"),
          !live && h("button", { className: "tcp-btn", title: "Remove it from the ledger; its staged results stay on disk", onClick: () => act({ action: "delete", jobs: [job.id] }, onChanged) }, "Delete")),
        logs !== null && h("pre", { className: "tcp-pre" }, logs || "(empty)"));
    }

    function ComputeTab({ sessionId, useProjection, full, back }) {
      const tasks = useProjection ? useProjection("tackTasks") : undefined;
      const [jobs, setJobs] = useState(null);
      const [error, setError] = useState("");
      const load = useCallback(async () => {
        if (!full && !sessionId) return;
        try {
          const data=await call(full ? ENDPOINT : ENDPOINT+"?"+new URLSearchParams({session:sessionId}));
          setJobs(data.jobs);
          setError("");
        } catch (cause) { setError(cause.message); }
      }, [sessionId,full]);
      useEffect(() => { void load(); }, [load, tasks]);
      const live = (jobs ?? []).some((job) => !TERMINAL.has(job.state));
      useEffect(() => {
        if (!live) return undefined;
        const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 5000);
        return () => clearInterval(timer);
      }, [live, load]);
      const [chosen,choose]=useState("");
      const records=(jobs||[]).map(j=>({...j,label:j.id+"  ›  "+j.label,job:j}));
      const row=records.find(e=>e.id===chosen)||records.find(e=>!TERMINAL.has(e.state))||records[0];
      const job=row?.job;
      // Only a scheduler identity can associate a compute job with an execution.
      const space=useJournal(job?.ref?.native_id?"api/tack/research?workspace=1":null,job?.updatedAt);
      const matches=space.data?.executions?.filter(e=>e.schedulerJobId && String(e.schedulerJobId)===String(job?.ref?.native_id))||[];
      const at=matches.length===1?matches[0]:null;
      const response=useJournal(at && "api/tack/research?"+new URLSearchParams({workflow:"1",run:at.run,execution:at.execution}),job?.updatedAt);
      const journal=response.data?.workflow || (job && {task_configs:[{task_id:job.id,task_type:job.cluster,status:job.state,reason:job.error}]});
      return h("div",{className:"tcp",style:{padding:0,width:"100%"}},h("style",null,CSS),
        h(WorkflowView,{key:job?.id,title:"Compute",back,journal,
          crumb:picker("Job",records,job?.id,choose),meta:at ? at.experimentName+"  ›  "+at.execution : "molq executor",
          actions:tool("refresh","Refresh",load),empty:error||(!jobs?"Loading…":full?"No compute jobs recorded.":"No compute job in this session."),
          summary:job && summaryLine(job.label,job.error||resources(job)||job.rawState||job.state,[job.cluster,job.rawState||job.state,job.plugin,duration(job.submittedAt,job.endedAt)].join("  /  ")),
          details:job && h(Job,{job,onChanged:load})}));
    }

    function Panel({back}) { return h(ComputeTab,{back,full:true}); }
    function Icon() {
      return h("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.7,strokeLinejoin:"round"},
        h("path",{d:"M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"}));
    }
    return {
      inject: ["slots", "layout", "sidebarRightTabs"],
      apply(ctx) {
        const slot="tack.compute.panel",key="tack-compute";
        ctx.slots.inject("main",()=>ctx.slots.register({name:"main",key,children:{[slot]:{kind:"single",scope:"session-maybe"}}},({renderSlot})=>renderSlot(slot,{})));
        ctx.slots.inject(slot,()=>ctx.slots.register({name:slot,inject:()=>({back:()=>ctx.layout.selectPanel(null)})},Panel));
        ctx.slots.inject("sidebar.panellist",()=>ctx.slots.register({name:"sidebar.panellist",id:key,label:"Compute",order:15},Icon));
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: KIND, priority: "extension", title: () => "Compute" }), "tack-compute: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, ComputeTab));
      },
    };
  },
});
