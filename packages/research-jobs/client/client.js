/* Research tab: the molab executions a session started, followed by tack web. DSH supplies React; no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/research-jobs",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useCallback, useEffect, useState } = React;
    /* Plugin viewer */
    const ENDPOINT = "api/tack/research";
    const TAB_ID = "@tack/research-jobs";
    const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

    const CSS = `
.trj { --trj-line:#dcdcd3; --trj-muted:#666a72; --trj-soft:#efefe9; --trj-blue:#1f4fd8; --trj-green:#17795a; --trj-amber:#a3620c; --trj-red:#b3372f;
  --trj-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace; height:100%; overflow:auto; padding:12px 14px; font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .trj { --trj-line:#30333a; --trj-muted:#9a9ea7; --trj-soft:#22252b; --trj-blue:#7f9cff; --trj-green:#4cc29a; --trj-amber:#e0a246; --trj-red:#ef7d74; } }
html.dark .trj, html[data-theme="dark"] .trj { --trj-line:#30333a; --trj-muted:#9a9ea7; --trj-soft:#22252b; --trj-blue:#7f9cff; --trj-green:#4cc29a; --trj-amber:#e0a246; --trj-red:#ef7d74; }
.trj * { box-sizing:border-box; }
.trj h2 { margin:0 0 10px; font-size:13px; font-weight:650; }
.trj-meta { color:var(--trj-muted); font-size:12px; }
.trj-mono { font-family:var(--trj-mono); font-size:11.5px; overflow-wrap:anywhere; }
.trj-card { border:1px solid var(--trj-line); border-radius:9px; padding:9px 11px; margin-bottom:8px; }
.trj-row { display:flex; align-items:center; gap:8px; min-width:0; }
.trj-grow { flex:1; }
.trj-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.trj-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--trj-muted); }
.trj-dot.is-queued, .trj-dot.is-running, .trj-dot.is-finalizing { background:var(--trj-blue); animation:trj-pulse 1.6s ease-in-out infinite; }
.trj-dot.is-succeeded { background:var(--trj-green); }
.trj-dot.is-failed, .trj-dot.is-interrupted { background:var(--trj-red); }
.trj-dot.is-cancelled { background:var(--trj-amber); }
@keyframes trj-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .trj-dot { animation:none !important; } }
.trj-warn { margin-top:6px; padding:5px 8px; border-radius:7px; background:var(--trj-soft); color:var(--trj-amber); font-size:12px; }
.trj-error { color:var(--trj-red); }
`;

    function Execution({ job }) {
      const local = job.backend === "local" || job.target === "local";
      return h("div", { className: "trj-card" },
        h("div", { className: "trj-row" },
          h("span", { className: `trj-dot is-${job.status}`, "aria-hidden": true }),
          h("span", { className: "trj-name", title: job.id }, `${job.experiment} / ${job.run} · ${job.execution}`),
          h("span", { className: "trj-grow" }),
          h("span", { className: "trj-meta" }, job.status)),
        h("div", { className: "trj-meta trj-mono" }, `${job.project} · target ${job.target ?? "?"}${job.backend ? ` (${job.backend})` : ""}`),
        h("div", { className: "trj-meta" }, `started ${job.startedAt.replace("T", " ").slice(0, 19)}${job.finishedAt ? ` · ended ${String(job.finishedAt).replace("T", " ").slice(0, 19)}` : ""}`),
        job.error && h("div", { className: "trj-error trj-mono" }, job.error),
        local && h("div", { className: "trj-warn" }, "Ran on the molab host (target local), not through molq: Tack's compute goes to the registered cluster."));
    }

    function ResearchTab({ sessionId, useProjection }) {
      const tasks = useProjection ? useProjection("tackTasks") : undefined;
      const [jobs, setJobs] = useState(null);
      const [error, setError] = useState("");
      const load = useCallback(async () => {
        if (!sessionId) return;
        try {
          const response = await fetch(`${ENDPOINT}?${new URLSearchParams({ session: sessionId })}`, { credentials: "same-origin", cache: "no-store" });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(body.error ?? `research service returned ${response.status}`);
          setJobs(body.executions); setError("");
        } catch (cause) { setError(cause.message); }
      }, [sessionId]);
      useEffect(() => { void load(); }, [load, tasks]);
      const live = (jobs ?? []).some((job) => !TERMINAL.has(job.status));
      useEffect(() => {
        if (!live) return undefined;
        const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 10000);
        return () => clearInterval(timer);
      }, [live, load]);
      const [revision,refresh]=useState(0);
      const state=useData(ENDPOINT+"?notes=1&graph=1",revision);
      return h("div",{className:"trj trj-board"},h("style",null,CSS+PANEL_CSS),h(Board,{key:sessionId,state,sessionJobs:jobs||[],sessionError:error,
        refresh:revision,requestRefresh:()=>{void load();refresh(n=>n+1)}}));
    }

    const PANEL = "tack-research";
    const SLOT = "tack.research.panel";
    const PANEL_CSS = `
.trj-board { width:100%; height:100%; min-width:0; display:flex; flex-direction:column; overflow:hidden; padding:var(--dsh-frame-top-clearance,0px) 0 0; }
.trj-board header { padding:14px 20px; border-bottom:1px solid var(--trj-line); }
.trj-board h1 { margin:0; font-size:16px; }
.trj-board button,.trj-board input { font:inherit; color:inherit; background:transparent; border:1px solid var(--trj-line); border-radius:8px; padding:6px 10px; }
.trj-board button { cursor:pointer; }
.trj-board button:hover { background:var(--trj-soft); }
.trj-board article { padding:22px clamp(16px,3vw,48px); font-size:14px; line-height:1.75; overflow-wrap:anywhere; }
.trj-board article h2 { font-size:21px; line-height:1.4; margin:8px 0 16px; }
.trj-board pre { padding:12px; font:12px/1.6 var(--trj-mono); white-space:pre-wrap; background:var(--trj-soft); border-radius:8px; max-height:50vh; overflow:auto; }
.trj-board .trj-logs { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
.trj-board .trj-logs button { font:12px var(--trj-mono); color:var(--trj-blue); }
.trj-board table { border-collapse:collapse; width:100%; font-size:13px; }
.trj-board th,.trj-board td { text-align:left; padding:7px; border-bottom:1px solid var(--trj-line); }
.trj-board summary { cursor:pointer; }
`;

    async function read(url, signal, init) {
      const response = await fetch(url, { credentials:"same-origin", cache:"no-store", signal, ...init });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || String(response.status));
      return data;
    }

    function useData(path, refresh, body) {
      const [state, set] = useState({});
      useEffect(() => {
        if (!path) return;
        const controller = new AbortController();
        const options = body ? { method:"POST", headers:{"Content-Type":"application/json"}, body } : {};
        read(path, controller.signal, options).then(
          (data) => { if (!controller.signal.aborted) set({ path, body, data }); },
          (err) => { if (!controller.signal.aborted) set({ path, body, error:err.message }); },
        );
        return () => controller.abort();
      }, [path, refresh, body]);
      return state.path === path && state.body === body ? state : {};
    }

    function Output({ id, stream }) {
      const result = useData("api/tack/compute", 0, JSON.stringify({ action:"logs", job:id, stream }));
      return h("pre", { className:result.error ? "trj-error" : "" },
        result.error || (result.data ? result.data.text || "(empty)" : "Loading…"));
    }

    // Render text and tables as React nodes. Never inject HTML from a notebook or log.
    function documentBlocks(text, open) {
      const inline = (line) => line.split(/(\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`)/g).map((part, key) => {
        if (part.startsWith("**")) return h("strong", { key }, part.slice(2,-2));
        if (part.startsWith("`")) return h("code", { key }, part.slice(1,-1));
        const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
        if (link && /^[\w.-]+\.md$/.test(link[2])) return h("button", { key, onClick:() => open(link[2]) }, link[1]);
        return link ? h("span", { key, title:link[2] }, link[1]) : part;
      });
      const blocks = [];
      const lines = text.split("\n");
      for (let i=0;i<lines.length;i++) {
        const line = lines[i];
        const key = i;
        if (line.startsWith("```")) {
          const code = [];
          while (++i < lines.length && !lines[i].startsWith("```")) code.push(lines[i]);
          blocks.push(h("pre", { key }, code.join("\n")));
        } else if (line.startsWith("|") && lines[i+1]?.match(/^\|[ |:-]+$/)) {
          const row = (line, tag, key) => h("tr", { key }, line.trim().replace(/^\||\|$/g,"").split("|").map((cell, k) => h(tag, {key:k}, inline(cell.trim()))));
          const rows = [];
          i++;
          while (lines[i+1]?.startsWith("|")) rows.push(row(lines[++i],"td",i));
          blocks.push(h("table",{key},h("thead",null,row(line,"th",0)),h("tbody",null,rows)));
        } else if (line.trim() && !line.startsWith("- [@")) {
          blocks.push(h(line.startsWith("# ") ? "h2" : line.startsWith("##") ? "h3" : "p", {key}, inline(line.replace(/^#+ /,""))));
        }
      }
      return blocks;
    }

    function Document({ note, refresh, open }) {
      const { data=note.local, error } = useData(note.local ? null : ENDPOINT + "?" + new URLSearchParams({ notes:"1", path:note.relPath }),refresh);
      if (!data) return h("p",{role:"status"},error || "Loading…");
      const jobs = [...new Set(data.body.match(/\bc-[a-f0-9]{8}-[a-f0-9]{3}\b/g))];
      const items = data.fields?.items;
      return h("article", null,
        h("div",{className:"trj-meta"},note.relPath," · ",note.updatedAt),
        jobs.length > 0 && h("div", {className:"trj-logs"}, jobs.map(id => h(JobLogs, {key:id,id}))),
        Array.isArray(items) && items.map((item,i) => h("div",{className:"trj-card",key:i},h("strong",null,item.status)," · ",item.title)),
        data.partial && h("p",{role:"alert"},"Preview truncated. Open the complete document in Workspace files."),
        documentBlocks(data.body,open),
        h("details",null,h("summary",null,"Source"),h("pre",null,data.raw ?? data.body)));
    }

    function JobLogs({ id }) {
      const [stream,set] = useState("");
      return h("div",{style:{maxWidth:"100%"}},["stdout","stderr"].map(s => h("button",{
        key:s, "aria-pressed":stream===s, onClick:()=>set(stream===s?"":s)
      },id," · ",s)), stream && h(Output,{id,stream}));
    }

    // A web host started before the notes API may still own live jobs. In that case
    // read the session's project documents through the same Remote as Workspace files.
    function WorkspaceNotes({ files, useSessions, refresh, back, requestRefresh }) {
      const sessions = useSessions(list => list.byId);
      const roots = new Map();
      for (const s of Object.values(sessions)) {
        if (s.cwd && /[/\\]projects[/\\][^/\\]+$/.test(s.cwd)) roots.set(s.cwd,s.id);
      }
      const [chosen,choose] = useState("");
      const root = roots.has(chosen) ? chosen : roots.keys().next().value;
      const sid = roots.get(root);
      const [state,set] = useState({});
      useEffect(()=>{
        if (!sid || !files) return;
        const controller = new AbortController();
        const {signal} = controller;
        async function load() {
          const list = await files.list(sid,"knowledges",signal);
          if (!list.ok) throw new Error("Cannot list project documents.");
          const notes = [];
          for (const entry of list.value.entries) {
            if (signal.aborted) return;
            if (entry.type !== "file" || !/^[^/\\]+\.md$/.test(entry.name)) continue;
            const relPath = "knowledges/"+entry.name;
            const result = await files.read(sid,relPath,{offset:1},signal);
            if (!result.ok) continue;
            const raw = result.value.text;
            const header = raw.match(/^---\n([\s\S]*?)\n---\n/);
            const field = key => header?.[1].split("\n").find(l=>l.startsWith(key+": "))?.slice(key.length+2).replace(/^['"]|['"]$/g,"");
            const body = raw.slice(header?.[0].length ?? 0);
            let fields={};
            try {fields=parseFields(header?.[1] || "") ?? {}} catch { /* retain the document body */ }
            notes.push({relPath,name:entry.name.slice(0,-3),title:body.match(/^# (.+)$/m)?.[1],cls:field("class"),status:field("status"),updatedAt:field("updated_at") || field("created_at"),local:{body,raw,fields,partial:!result.value.eof}});
          }
          if (!signal.aborted) set({sid,data:{notes}});
        }
        load().catch(error=>{if (!signal.aborted) set({sid,error:error.message});});
        return ()=>controller.abort();
      },[sid,files,refresh]);
      return h(Board,{key:sid,back,refresh,requestRefresh,state:!sid || !files ? {error:"No project workspace available. Open a Molab project session."} : state.sid===sid ? state : {},
        picker: h("select",{value:root,onChange:e=>choose(e.target.value),"aria-label":"Project"},[...roots.keys()].map(dir=>h("option",{key:dir,value:dir},dir.split(/[/\\]/).pop())))});
    }

    function ResearchPanel({ back, useSessions, files }) {
      const [revision, refresh] = useState(0);
      const state = useData(ENDPOINT+"?notes=1&graph=1",revision);
      const props = {back,refresh:revision,requestRefresh:()=>refresh(n=>n+1)};
      return h("div",{className:"trj trj-board"},h("style",null,CSS+PANEL_CSS),
        state.data && !Array.isArray(state.data.notes) ? h(WorkspaceNotes,{...props,files,useSessions}) : h(Board,{...props,state}));
    }

    // Older running Tack hosts only expose workspace files. Interpret explicit
    // Markdown relations there; never infer an edge from order or filenames.
    function workspaceGraph(notes) {
      const paths=new Set(notes.map(n=>n.relPath));
      const edges=new Map();
      for(const {relPath:source,local} of notes) {
        const body=local.body.replace(/```[\s\S]*?```/g,"");
        for(const [,label,href] of body.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) {
          const role=label.match(/^@(cites|derived_from|supports|contradicts|references)\b/)?.[1] || "references";
          const kind=href.startsWith("molab:")?"ref":/^https?:/.test(href)?"external":"document";
          let target=href;
          if(kind==="document") {
            if(!href || href.startsWith("#")) continue;
            try {target=decodeURIComponent(new URL(href,"https://local/"+source).pathname.slice(1))} catch {continue}
            if(!paths.has(target))continue;
          }
          edges.set(JSON.stringify([source,target,role]),{source,target,role,kind});
        }
      }
      return [...edges.values()];
    }

    // One parent, a focal document, three direct links and at most two
    // continuations. Every visible edge retains the source, target and role.
    function knowledgeBranch(notes,edges,focus,compact) {
      const byId=new Map(notes.map(n=>[n.relPath,n]));
      const links=edges.filter(e=>byId.has(e.source)&&byId.has(e.target)&&e.source!==e.target)
        .sort((a,b)=>Number(a.role==="references")-Number(b.role==="references"));
      const used=new Set([focus]),tree=[];
      const parent=links.find(e=>e.target===focus&&byId.get(e.source).cls==="Plan") || links.find(e=>e.target===focus);
      const nodes=[];
      function add(id,col,row,large=false) {
        const doc=byId.get(id);
        if(!doc)return;
        used.add(id);
        nodes.push({id,label:doc.name,detail:doc.title,cls:doc.cls||"Note",x:10+col*(compact?218:273),y:row*173+(large?0:10)+12,w:compact?175:206,h:large?113:94});
      }
      if(parent){tree.push(parent);add(parent.source,0,1,true)}
      const center=parent?1:0;
      add(focus,center,1,true);
      const branches=[];
      const priority=e=>{
        const cls=byId.get(e.target).cls;
        const continues=links.some(l=>l.source===e.target && l.target!==focus);
        return (["Report","Finding","Observation"].includes(cls)?0:6)+(continues?0:3)+(e.role==="references"?1:0);
      };
      for(const e of links.filter(e=>e.source===focus).sort((a,b)=>priority(a)-priority(b))) {
        if(used.has(e.target))continue;
        used.add(e.target);branches.push(e);tree.push(e);
        if(branches.length===3)break;
      }
      branches.forEach((e,i)=>{
        const row=i+1-(branches.length-1)/2;
        add(e.target,center+1,row);
        const next=links.find(l=>l.source===e.target&&!used.has(l.target));
        if(!compact&&next&&tree.length<6){tree.push(next);add(next.target,center+2,row)}
      });
      return {nodes,tree};
    }

    function ExecutionDetails({row,refresh,scoped}) {
      const [stream,setStream]=useState("run");
      const [offset,setOffset]=useState(0);
      const {data,error}=useData(ENDPOINT+"?"+new URLSearchParams({workflow:"1",run:row.run,execution:row.execution,stream,offset}),refresh);
      return h("div",null,scoped && h(Execution,{job:row}),
        h("h3",null,row.experimentName||row.experiment,"  /  ",row.execution),
        row.errorMessage && h("pre",{role:"alert"},row.errorMessage),
        ["run","stdout","stderr","assets"].map(name=>h("button",{key:name,"aria-pressed":name===stream,onClick:()=>{setStream(name);setOffset(0)}},name==="run"?"run.log":name)),
        data?.assets ? data.assets.length ? data.assets.map(a=>h("details",{key:a.ref},
          h("summary",null,a.title||a.ref),h("p",null,[a.task,a.mediaType,a.size!=null&&a.size+" bytes"].filter(Boolean).join("  /  ")),h("code",null,a.ref))) :
          h("p",null,"No assets recorded.") : h("pre",null,error||(!data?"Loading…":data.text||"(empty)")),
        offset>0 && action("Start",()=>setOffset(0)),
        data?.eof===false && action("Next",()=>setOffset(data.nextOffset)));
    }

    const keyOf=e=>e.run+"/"+e.execution;
    function Board({back,state,refresh,requestRefresh,picker:workspace,sessionJobs,sessionError}) {
      const scoped=!!sessionJobs;
      const [view,change]=useState(scoped?"Workflow":"Knowledge");
      const [doc,select]=useState("");
      const [drawer,show]=useState("");
      const [run,setRun]=useState("");
      const [asset,setAsset]=useState("");
      const notes=state.data?.notes ?? [];
      const edges=state.data?.edges ?? workspaceGraph(notes);
      const space=useData(ENDPOINT+"?workspace=1",refresh);
      const all=space.data?.executions||[];
      const rows=scoped?sessionJobs.map(j=>({...j,...all.find(a=>a.execution===j.execution&&
        (a.run===j.run||a.runName===j.run)&&(a.experiment===j.experiment||a.experimentName===j.experiment))})):all;
      const executions=rows.map(e=>({...e,id:keyOf(e),label:[e.experimentName||e.experiment,e.runName||e.run,e.execution].join("  ›  ")}));
      const current=executions.find(e=>e.id===run)||executions.find(e=>e.status==="running")||executions[0];
      const response=useData(current && view==="Workflow"?ENDPOINT+"?"+new URLSearchParams({workflow:"1",run:current.run,execution:current.execution}):null,refresh);
      const newest=notes.slice().sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt));
      const center=notes.find(n=>n.relPath===doc)||newest.filter(n=>n.cls==="Report").sort((a,b)=>
        edges.filter(e=>e.source===b.relPath&&e.kind==="document").length-edges.filter(e=>e.source===a.relPath&&e.kind==="document").length)[0]||newest[0];
      const close=()=>show("");
      const navigate=v=>{close();change(v)};
      useEffect(()=>{
        if(view!=="Workflow" || !current || TERMINAL.has(current.status))return;
        const timer=setInterval(()=>{if(document.visibilityState==="visible")requestRefresh()},10000);
        return ()=>clearInterval(timer);
      },[view,current?.id,current?.status]);
      const controls=tool("refresh","Refresh",requestRefresh);
      const views=["Knowledge","Workflow","Assets"];
      const crumb=workspace || all[0]?.projectName;
      const shared={title:"Research",back,views,view,change:navigate,crumb};
      if(view==="Workflow") {
        const journal=response.data?.workflow;
        return h(WorkflowView,{...shared,key:current?.id,journal,actions:controls,
          meta:picker("Execution",executions,current?.id,setRun) || (scoped?"Session executions":"Project executions"),
          empty:sessionError || space.error || response.error || (!current ? scoped?"No execution in this session.":"No executions in this project.":response.data?"No journal tasks recorded.":"Loading…"),
          summary:summaryLine(current ? current.status+" · "+current.execution : "Latest project knowledge",
            current?.errorMessage || current?.error || newest[0]?.name,[current?.backend,newest[0]?.updatedAt].filter(Boolean).join("  /  "),"Knowledge",()=>navigate("Knowledge")),
          details:current && h(ExecutionDetails,{row:current,scoped,refresh})});
      }
      const assets=[...new Set(edges.filter(e=>e.target.startsWith("molab:asset/")).map(e=>e.target))];
      if(view==="Assets") {
        const ref=assets.includes(asset)?asset:assets[0];
        const sources=notes.filter(n=>edges.some(e=>e.target===ref&&e.source===n.relPath));
        return h(Bench,{...shared,tools:picker("Asset",assets.map(id=>({id,label:id.slice(12)})),ref,setAsset),controls,
          nodes:sources.map((n,i)=>({id:n.relPath,label:n.name,cls:n.cls||"Note",x:10+i*229,y:8,w:196,h:96})),open:n=>{select(n.id);navigate("Knowledge")},
          empty:state.error||"No asset references in the project documents.",foot:assets.length+" referenced assets",
          summary:ref&&summaryLine(ref,sources.length+" source documents","Open a document to inspect its references.")});
      }
      const path=center?.relPath;
      const focus=drawer==="map"?path:drawer||path;
      const note=notes.find(n=>n.relPath===focus);
      const matches=executions.filter(row=>edges.some(e=>e.source===focus&&e.target.startsWith("molab:")&&
        ["/run/"+row.run,"/run/"+row.run+"/execution/"+row.execution].some(s=>e.target.endsWith(s))));
      const trace=e=>{setRun(e.id);navigate("Workflow")};
      const {nodes,tree}=knowledgeBranch(notes,edges,path,scoped);
      const visible=new Set(nodes.map(n=>n.id));
      const links=edges.filter(e=>tree.includes(e)||(drawer && (e.source===focus||e.target===focus)&&visible.has(e.source)&&visible.has(e.target)));
      const map={nodes:notes.map(({local,...n})=>({hostPath:"",tags:[],format:"markdown",...n})),edges,remote:Array.isArray(state.data?.edges),
        notes:notes.map(n=>({...n,body:"",fields:{},cards:[],links:[],...n.local}))};
      const open=file=>{const target=notes.find(n=>n.relPath===focus.replace(/[^/]+$/,file));if(target)show(target.relPath)};
      return h(Bench,{...shared,tools:h(React.Fragment,null,picker("Document",notes.map(n=>({id:n.relPath,label:n.name})),path,v=>{close();select(v)}),nodes.length+" of "+notes.length+" documents"),
        nodes,edges:links.map(e=>({from:e.source,to:e.target,role:e.role})),selected:drawer,open:n=>show(n.id),
        controls:h(React.Fragment,null,controls,viewerSource&&notes.length>0&&action("Show links",()=>show("map"))),
        foot:[...new Set(links.map(e=>e.role)),links.length+" links visible"].join("　 ·　 "),
        empty:state.error||(!state.data?"Loading…":"No knowledge documents"),
        summary:note&&summaryLine(note.name+".md　·　"+note.cls,note.title,note.updatedAt,matches.length?"Trace run":"Read document",()=>matches.length?trace(matches[0]):show(focus)),
        caption:note?.name,close,wide:drawer==="map",
        drawer:drawer==="map"?h(Workspace,{title:"Knowledge",back:close,graph:map,open:show,close}):
          drawer&&note&&h("div",null,h("div",{className:"lab-pad"},action("Focus document",()=>{select(focus);close()}),
            matches.map(e=>h("div",{key:e.id},action("Open "+(e.experimentName||e.experiment)+" · "+(e.runName||e.run)+" · "+e.execution,()=>trace(e))))),
            h(Document,{key:focus,note,refresh,open}))});
    }

    function ResearchIcon() {
      return h("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.8,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},
        h("path",{d:"M8 3h8M10 3v7L4 19a1.4 1.4 0 0 0 1 2h14a1.4 1.4 0 0 0 1-2l-6-9V3M8 14h8"}));
    }

    return {
      inject: ["slots", "layout", "sidebarRightTabs", "remote", "remote.workspaceFiles"],
      apply(ctx) {
        ctx.slots.inject("main", () => ctx.slots.register({ name:"main", key:PANEL, children:{ [SLOT]:{ kind:"single", scope:"session-maybe" } } }, ({renderSlot}) => renderSlot(SLOT, {})));
        ctx.slots.inject(SLOT, () => ctx.slots.register({ name:SLOT, inject:()=>({files:ctx.remote?.workspaceFiles,back:()=>ctx.layout.selectPanel(null)}) }, ResearchPanel));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name:"sidebar.panellist", id:PANEL, label:"Research", order:11 }, ResearchIcon));
        if (location.hash === "#research") setTimeout(()=>ctx.layout.selectPanel(PANEL),0);
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: "research", priority: "extension", title: () => "Research" }), "tack-research-jobs: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, ResearchTab));
      },
    };
  },
});
