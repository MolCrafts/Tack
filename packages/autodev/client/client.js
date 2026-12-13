/* Autodev panel. DSH supplies React through its browser module table: no second React root, no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/autodev",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState } = React;
    /* Plugin viewer */
    const ENDPOINT = "api/tack/autodev";
    const PANEL_SLOT = "tack.autodev.panel";
    const POLL_MS = 3000;

    const CSS = `
.twf { --twf-bg:#f7f7f4; --twf-surface:#fff; --twf-soft:#efefe9; --twf-line:#dcdcd3; --twf-ink:#16181d; --twf-muted:#666a72; --twf-faint:#a9aba4;
  --twf-blue:#1f4fd8; --twf-green:#17795a; --twf-amber:#a3620c; --twf-red:#b3372f; --twf-ring:#1f4fd822;
  --twf-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
  display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; width:100%; height:100%; overflow:hidden;
  padding-top:var(--dsh-frame-top-clearance,0px); background:var(--twf-bg); color:var(--twf-ink); font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Noto Sans SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .twf { --twf-bg:#121317; --twf-surface:#1a1c21; --twf-soft:#22252b; --twf-line:#30333a; --twf-ink:#e8e9ec; --twf-muted:#9a9ea7; --twf-faint:#5d6169; --twf-blue:#7f9cff; --twf-green:#4cc29a; --twf-amber:#e0a246; --twf-red:#ef7d74; --twf-ring:#7f9cff33; } }
html.dark .twf, html[data-theme="dark"] .twf { --twf-bg:#121317; --twf-surface:#1a1c21; --twf-soft:#22252b; --twf-line:#30333a; --twf-ink:#e8e9ec; --twf-muted:#9a9ea7; --twf-faint:#5d6169; --twf-blue:#7f9cff; --twf-green:#4cc29a; --twf-amber:#e0a246; --twf-red:#ef7d74; --twf-ring:#7f9cff33; }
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
.twf-btn.is-primary { background:var(--twf-blue); border-color:var(--twf-blue); color:#fff; }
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

    // phase() advances the script. An agent can independently override phase
    // in its call options. Sequence is only a join key, never an ownership hint.
    function callGroups(run) {
      const tasks=run?.journal?.task_configs || [];
      const agents=new Map((run?.agents||[]).map(a=>["agent-"+a.seq,{...a,id:"agent-"+a.seq}]));
      for(const t of tasks.filter(t=>t.task_type==="agent")) {
        const a=agents.get(t.task_id);
        const phase=typeof t.config?.phase==="string" && t.config.phase.trim() || a?.phase;
        agents.set(t.task_id,{...a,id:t.task_id,label:a?.label||t.reason,phase,outcome:t.status==="skipped"&&a?.outcome==="cancelled"?"cancelled":t.status||a?.outcome});
      }
      const names=new Set((run?.phases||[]).map(p=>p.title));
      for(const t of tasks)if(t.task_type==="phase")names.add(t.task_id);
      for(const a of agents.values())if(a.phase)names.add(a.phase);
      const groups=[...names].map(name=>({id:name,label:name,calls:[]}));
      const unknown={id:"@unassigned",label:"Unassigned",calls:[]};
      for(const agent of agents.values())(groups.find(g=>g.id===agent.phase)||unknown).calls.push(agent);
      if(unknown.calls.length)groups.push(unknown);
      for(const group of groups) {
        const states=group.calls.map(a=>a.outcome);
        const task=tasks.find(t=>t.task_type==="phase"&&t.task_id===group.id);
        group.status=states.length ? ["running","failed","cancelled","skipped","completed"].find(s=>states.includes(s)) :
          task?.status || (run.phase===group.id?run.status:"pending");
        group.meta=states.length ? states.length+" call"+(states.length===1?"":"s") : "No calls";
      }
      return groups;
    }

    function AutodevPanel({useSessions,showConversation}) {
      const sessionId=useSessions(list=>Object.values(list.byId).find(s=>s.retainedBy?.mainView>0)?.id);
      return h(AutodevTab,{sessionId,back:showConversation,full:true});
    }

    function AutodevTab({sessionId,useProjection,back,full=false}) {
      const tasks=useProjection?.("tackTasks");
      const [state,refresh]=usePoll(signal=>call(!full && sessionId?{session:sessionId}:{},{signal}),[sessionId,full]);
      useEffect(()=>{refresh()},[tasks]);
      const [selected,setSelected]=useState(null);
      const runs=state.value?.runs ?? [];
      const current=runs.find(r=>r.id===selected) ?? runs.find(r=>r.status==="running") ?? runs[0];
      return h("div",{className:"twf"},h("style",null,CSS),h(RunDetail,{key:current?.id||"empty",runId:current?.id,
        data:state.value,runs,error:state.error,refresh,select:setSelected,sessionId,back,full}));
    }

    function RunDetail(props) {
      const {runId}=props;
      const [state]=usePoll(signal=>runId?call({run:runId},{signal}).then(r=>r.run):Promise.resolve(null),[runId]);
      return h(RunGraph,{...props,run:runId?state.value:null,error:state.error||props.error});
    }

    function RunGraph({run,runId,runs,error,refresh,select,sessionId,back,full,data}) {
      const [drawer,show]=useState("");
      const [expanded,expand]=useState(false);
      const [view,change]=useState("Workflow");
      const groups=callGroups(run);
      const calls=groups.flatMap(g=>g.calls);
      const active=calls.find(a=>a.outcome==="running")||calls.find(a=>a.outcome==="failed")||calls.at(-1);
      const count=full?6:3;
      const [page,move]=useState(null);
      const activeIndex=groups.findIndex(g=>g.calls.includes(active));
      const start=page ?? Math.max(0,activeIndex-count+1);
      const visible=groups.slice(start,start+count);
      const nodes=[],edges=[];
      visible.forEach((g,i)=>{
        const x=10+i*185;
        nodes.push({...g,x,y:8,w:144,h:100});
        // Dashed guide denotes declared phase order, never a task dependency.
        if(i && g.id!=="@unassigned" && run.phases[start+i]?.title===g.id)
          edges.push({from:visible[i-1].id,to:g.id,role:"order"});
        if(expanded)g.calls.forEach((a,j)=>nodes.push({id:a.id,label:a.id,detail:a.label,status:a.outcome,x,y:185+j*101,w:144,h:78}));
      });
      const group=groups.find(g=>g.id===drawer);
      const agent=calls.find(a=>a.id===drawer);
      const task=run?.journal?.task_configs.find(t=>t.task_id===drawer);
      const detached=run && !run.cancellable && run.status!=="running" && run.journal?.status==="running";
      const close=()=>show("");
      const journal=run?.journal;
      const loc=journal ? [journal.workspace,journal.experiment,journal.run,journal.execution].join("  ›  ") : run?.id.slice(0,8);
      const raw={task_configs:groups.flatMap(g=>[
        {id:g.id,type:g.meta,label:g.label,status:g.status},
        ...g.calls.map(a=>({id:a.id,type:a.phase||"Unassigned",label:a.label,status:a.outcome})),
      ]),links:[
        ...(run?.phases||[]).slice(1).map((p,i)=>({from:run.phases[i].title,to:p.title,kind:"control"})),
        ...groups.flatMap(g=>g.calls.filter(a=>a.phase).map(a=>({from:g.id,to:a.id,kind:"control"}))),
      ]};
      const workflow=view==="Workflow";
      const asset=run?.value!==undefined && view==="Assets";
      const chosen=agent || active;
      const status=detached
        ? "Journal running · board detached" : run?.status==="error" ? run.error : journal?.status||run?.status;
      return h(Bench,{title:"Autodev",back,views:["Workflow","Knowledge","Assets"],view,change:v=>{close();change(v)},
        crumb:picker("Run",runs.map(r=>({id:r.id,label:r.id===runId&&loc?loc:r.id.slice(0,8)+" · "+r.status})),runId,select),
        tools:h(React.Fragment,null,workflow && h("b",null,"Call groups"),
          workflow && groups.length>count && picker("Phases",groups.map((g,i)=>({id:String(i),label:i===start?"Groups "+(start+1)+"–"+(start+visible.length)+" of "+groups.length:(i+1)+" · "+g.label})),String(start),v=>move(Number(v)))),
        nodes:workflow?nodes:asset?[{id:"result",label:"result.json",status:"completed",meta:"out/",x:10,y:8,w:180,h:104}]:[],edges:workflow?edges:[],
        controls:h(React.Fragment,null,workflow&&calls.length>0&&action(expanded?"Hide calls":"Show calls",()=>expand(!expanded),expanded),
          run&&tool("logs","Run logs",()=>show("logs")),full&&data?.autodev&&tool("add","Start a run",()=>show("start"))),
        open:n=>{if(n.calls)expand(true);show(n.id)},selected:drawer,
        foot:run && h(React.Fragment,null,groups.length+" groups  /  "+calls.length+" agent calls",workflow&&"·  Phase order",
          workflow && viewerSource && full && action("Full graph",()=>show("full"))),
        empty:error||(!data||runId&&!run?"Loading…":!run?"No Autodev run recorded here.":view==="Assets"?"No result artifact.":"No knowledge documents recorded."),
        summary:run && summaryLine(chosen?h(React.Fragment,null,chosen.id,"　",h(Badge,{node:{status:chosen.outcome}})):run.name,
          chosen?.label || run.description,[chosen && (chosen.phase || "Unassigned"),run.saved?.provider,status,error].filter(Boolean).join("  /  "),
          workflow && !expanded?"View agent calls":"Run logs",()=>workflow&&!expanded?expand(true):show("logs")),
        close,caption:group?.label || agent?.id || (drawer==="start"?"Start a run":drawer==="result"?"out/result.json":"Run details"),wide:drawer==="full",
        drawer:drawer && (drawer==="full"?h(Workspace,{title:"Workflow",back:close,graph:raw,open:show,close}):
          h("div",{className:"lab-pad"},drawer==="start" ?
            h(StartCard,{workflow:data.autodev,providers:data.providers??[],provider:data.provider,sessionId,onStarted:id=>{close();select(id);refresh()}}):
            drawer==="result"?h("pre",null,JSON.stringify(run.value,null,2)):
            agent||group ? h(React.Fragment,null,
              h(Badge,{node:{status:agent?.outcome||group?.status}}),
              h("h3",{style:{marginBlock:16}},agent?.label||group?.meta),
              agent && h("p",null,"Call group · ",agent.phase||"Unassigned"),
              group && group.calls.map(a=>h("div",{key:a.id},action(a.id+"  ·  "+a.label,()=>show(a.id)))),
              task && h("pre",{className:"twf-pre"},[task.started_at&&"Started  "+task.started_at,task.finished_at&&"Finished  "+task.finished_at,task.error?.message].filter(Boolean).join("\n")),
              h("p",null,run.saved?.provider,"  /  ",journal?.execution,detached?"  /  Board detached":""),
              action("Run logs",()=>show("logs"))) :
            run && h(Inspector,{run:{...run,agents:calls},onCancelled:refresh})))});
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
      inject: ["slots", "layout", "sidebarRightTabs"],
      apply(ctx) {
        if (location.hash === "#autodev") setTimeout(()=>ctx.layout.selectPanel("tack-autodev"),0);
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: "@tack/autodev", kind: "autodev", priority: "extension", title: () => "Autodev" }), "tack-autodev: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: "@tack/autodev" }, AutodevTab));
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "tack-autodev", children: { [PANEL_SLOT]: { kind: "single", scope: "session-maybe" } } }, AutodevMain));
        ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register({ name: PANEL_SLOT, inject: () => ({ showConversation: () => ctx.layout.selectPanel(null) }) }, AutodevPanel));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "tack-autodev", label: "Autodev", order: 12 }, AutodevIcon));
      },
    };
  },
});
