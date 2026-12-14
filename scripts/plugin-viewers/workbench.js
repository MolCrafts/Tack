// The plugin layer's graph-first workbench: knowledge map (macro) and FlowGram
// (micro, left to right, trunk edges by default) over records @tack/lab writes.
// Not run directly: build.mjs splices it into each plugin's lib/client.js.
// Included inside the owning client's factory. All sizing is relative to the slot.
const benchStyles = `
.lab-view {
  --paper:var(--tack-paper,#fff); --ink:var(--tack-ink,#172137); --soft:var(--tack-canvas,#f5f8fc);
  --muted:var(--tack-muted,#52627c); --line:var(--tack-edge,#dbe2ed); --brand:var(--tack-accent,#2959cc);
  --good:var(--tack-success,#087956); --bad:var(--tack-danger,#b22640); --wire:var(--tack-wire,#a5b8d0);
  container:bench / inline-size; display:flex; flex-direction:column; width:100%; height:100%;
  min-width:0; min-height:0; overflow:hidden; background:var(--paper); color:var(--ink);
  font:13px/1.5 var(--dsw-font-family,system-ui,sans-serif);
}
.lab-view * { box-sizing:border-box; }
.lab-view :is(select,button) {
  border:1px solid transparent; border-radius:7px; color:inherit; font:inherit; background:none; cursor:pointer;
}
.lab-view button { padding:5px 8px; }
.lab-view button:disabled { opacity:.5; cursor:default; }
.lab-view button:hover:not(:disabled), .lab-view button[aria-pressed=true] {
  background:var(--tack-selection,#e8efff); color:var(--brand);
}
.lab-view :focus-visible { outline:2px solid var(--brand); outline-offset:2px; }
.lab-view select { max-width:min(42cqw,310px); padding:5px; background:var(--paper); border-color:var(--line); text-overflow:ellipsis; }
.lab-title,.lab-tools,.lab-foot,.lab-summary { flex:none; display:flex; align-items:center; gap:9px; padding:8px 16px; flex-wrap:wrap; }
.lab-title { min-height:52px; border-bottom:1px solid var(--line); }
.lab-title strong { font-size:15px; font-weight:650; }
.lab-title nav { display:flex; gap:4px; margin-left:auto; }
.lab-title nav button { display:flex; align-items:center; gap:6px; color:var(--muted); }
.lab-grow { flex:1; min-width:0; }
.lab-tools,.lab-foot { color:var(--muted); font-size:12px; }
.lab-tools { border-bottom:1px solid var(--line); background:var(--paper); }
.lab-foot { position:absolute; z-index:1; right:12px; bottom:12px; padding:3px 6px; gap:5px;
  max-width:calc(100% - 24px); border:1px solid var(--line); border-radius:8px; background:var(--paper); }
.lab-foot .tk-tool { padding:4px; display:grid; place-items:center; }
.lab-summary { max-height:28%; overflow:auto; align-items:start; padding-block:12px; border-top:1px solid var(--line); }
.lab-context { flex:1; min-width:min(100%,210px); overflow-wrap:anywhere; }
.lab-context b { font-size:14px; font-weight:650; }
.lab-context p { margin:4px 0; color:var(--muted); white-space:pre-wrap; }
.lab-context small { font-size:12px; color:var(--muted); }
.lab-canvas { position:relative; display:flex; flex-direction:column; min-height:0; flex:1; }
.lab-viewport { overflow:auto; min-height:0; flex:1; display:flex; padding:16px 20px 58px; overscroll-behavior:contain; }
.lab-empty { margin:auto; padding:24px; text-align:center; color:var(--muted); max-width:360px; overflow-wrap:anywhere; }
.lab-view .lab-node {
  position:absolute; display:flex; flex-direction:column; align-items:flex-start; justify-content:center;
  gap:5px; text-align:left; border:1px solid var(--line); border-radius:10px; padding:10px 14px; background:var(--paper);
  box-shadow:0 2px 6px #2037600e; white-space:normal;
}
.lab-view .lab-node b { font-size:14px; line-height:1.35; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.lab-node small { color:var(--muted); font-size:12px; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; max-width:100%; }
.lab-view .lab-node:hover,.lab-view .lab-node[aria-pressed=true] { border-color:var(--brand); }
.lab-status { display:inline-flex; align-items:center; gap:5px; padding:2px 7px; border-radius:999px;
  background:color-mix(in srgb,var(--tone) 9%,var(--paper)); color:var(--tone); font-weight:600; font-size:11px; }
.lab-view .tack-detail { bottom:58px; }
.lab-view .tack-detail[data-full] { bottom:16px; }
.lab-pad { padding:16px; }
.lab-pad details { margin-top:12px; }
.lab-pad dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:5px 14px; }
.lab-pad dt { color:var(--muted); }
.lab-pad dd { margin:0; }
.lab-pad pre { white-space:pre-wrap; overflow-wrap:anywhere; font-size:12px; }
.lab-pad :is(.tcp-job,.ttf-card) { border:0; padding:0; margin-top:14px; }
.lab-view :is(.is-danger,.tcp-error,.ttf-error) { color:var(--bad); }
.lab-view :is(.tcp-btn,.ttf-btn) { border-color:var(--line); }
@container bench (max-width:520px) {
  .lab-title,.lab-tools,.lab-summary { padding-inline:10px; }
  .lab-title nav { margin-left:0; }
  .lab-foot { left:8px; right:8px; bottom:8px; max-width:none; }
  .lab-view .tack-detail[data-full] { bottom:8px; }
}
`;

function action(label,onClick,pressed) {
  return h("button",{type:"button",onClick,"aria-pressed":pressed},label);
}
function picker(label,items,value,onChange) {
  return items.length ? h("select",{"aria-label":label,value,onChange:e=>onChange(e.target.value),title:items.find(i=>i.id===value)?.label},
    items.map(i=>h("option",{key:i.id,value:i.id},i.label))) : null;
}
function tone(n) {
  if(n.cls) return graphModel.MAP_CLASS_COLORS?.[n.cls] || "var(--brand)";
  if(["failed","error","lost","blocked","interrupted"].includes(n.status))return "var(--bad)";
  if(["completed","succeeded","done","ready"].includes(n.status))return "var(--good)";
  return n.status==="running" ? "var(--brand)" : "var(--muted)";
}
function Badge({node}) {
  const label=node.cls || node.status || "pending";
  const d=node.cls ? "M4 2h8l4 4v12H4zM7 10h6M7 14h4" : tone(node)==="var(--good)" ? "M3 10l5 5 9-10" : node.status==="running" ? "M17 10a7 7 0 1 1-2-5l2 2m0-5v5h-5" : "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0";
  return h("span",{className:"lab-status",style:{"--tone":tone(node)}},
    h("svg",{width:15,height:15,viewBox:"0 0 20 20",fill:"none",stroke:"currentColor",strokeWidth:1.8},h("path",{d})),
    label[0].toUpperCase()+label.slice(1));
}

// A journal can contain cycles, duplicate links and independent tasks. Take
// one incoming edge per reachable node. Never connect neighbours by index.
function backbone(nodes,edges) {
  const seen=new Set(),tree=[];
  const roots=nodes.filter(n=>!edges.some(e=>e.to===n.id));
  for(const start of [...roots,...nodes]) {
    if(seen.has(start.id))continue;
    const queue=[start.id];
    seen.add(start.id);
    for(const id of queue) for(const edge of edges) {
      if(edge.from!==id || seen.has(edge.to))continue;
      seen.add(edge.to);queue.push(edge.to);tree.push(edge);
    }
  }
  return tree;
}

function journalGraph(journal) {
  const tasks=(journal?.task_configs || []).map(t=>({...t,id:t.task_id ?? t.id,type:t.task_type ?? t.type})).filter(t=>typeof t.id==="string");
  const links=(journal?.links || []).map(l=>({...l,from:l.from ?? l.source,to:l.to ?? l.target}));
  const doc=graphModel.buildFlowgramDocument?.({task_configs:tasks,links});
  const ids=new Set(tasks.map(t=>t.id));
  const edges=doc ? doc.edges.map(e=>({from:e.sourceNodeID,to:e.targetNodeID,role:e.kind})) : links.filter(e=>ids.has(e.from)&&ids.has(e.to));
  const nodes=tasks.map(t=>({id:t.id,label:t.id,status:t.status,meta:t.type,detail:t.error?.message || t.reason,task:t}));
  return {nodes,edges};
}

function Diagram({nodes,edges,selected,open,zoom}) {
  const ref=React.useRef(null);
  const [size,setSize]=useState({width:900,height:440});
  useEffect(()=>{
    const observer=new ResizeObserver(([entry])=>setSize(entry.contentRect));
    observer.observe(ref.current);
    return ()=>observer.disconnect();
  },[]);
  const positions=new Map(nodes.map(n=>[n.id,n]));
  const width=Math.max(...nodes.map(n=>n.x+n.w))+20;
  const height=Math.max(...nodes.map(n=>n.y+n.h))+16;
  const scale=Math.max(.78,Math.min(1,size.width/width,size.height/height))*zoom;
  return h("div",{ref,className:"lab-viewport",tabIndex:0,role:"region","aria-label":"Graph canvas"},
    h("div",{style:{margin:"auto",flex:"none",width:width*scale,height:height*scale}},
      h("div",{style:{position:"relative",width,height,transform:"scale("+scale+")",transformOrigin:"top left"}},
        h("svg",{width,height,"aria-hidden":true,style:{position:"absolute",overflow:"visible"}},edges.map(({from,to,role},i)=>{
          const a=positions.get(from),b=positions.get(to);
          if(!a||!b)return null;
          const x=a.x+a.w,y=a.y+a.h/2,u=b.x,v=b.y+b.h/2;
          const ctrl=(u-x)*.48;
          const path=x<u ? "M"+x+" "+y+" C"+[x+ctrl,y,u-ctrl,v,u-5,v].join(" ") :
            "M"+x+" "+y+" C"+[x+70,y-130,u-70,v-130,u-5,v].join(" ");
          return h("g",{key:i,fill:"none",stroke:role==="cites"||role==="derived_from"?"#ac72ce":"var(--wire)",strokeWidth:1.6},
            h("title",null,from+" → "+to+" · "+(role||"link")),
            h("path",{d:path,strokeDasharray:["references","control","order"].includes(role)?"4 4":undefined}),
            h("path",{d:"M"+(u-10)+" "+(v-5)+"l6 5-6 5"}));
        })),
        nodes.map(n=>h("button",{key:n.id,className:"lab-node"+(n.cls?" lab-doc":""),title:[n.label,n.detail].filter(Boolean).join(" · "),
          "data-status":n.status,"aria-pressed":selected===n.id,onClick:()=>open(n),
          style:{left:n.x,top:n.y,width:n.w,height:n.h,"--tone":tone(n),"--wire":n.status==="running"?"var(--brand)":undefined}},
          n.cls && h(Badge,{node:n}),h("b",null,n.label),!n.cls && h(Badge,{node:n}),n.meta && h("small",null,n.meta))))));
}

function Bench({title,crumb,views=["Workflow"],view=views[0],change,tools,nodes=[],edges=[],open,selected,empty,
  summary,caption,drawer,close,foot,controls,back}) {
  const [zoom,setZoom]=useState(1);
  const [wide,setWide]=useState(false);
  return h("section",{className:"lab-view","aria-label":title,onKeyDown:event=>{
    if(event.key!=="Escape" || !drawer || event.target.matches("input,textarea,select,[contenteditable=true]")) return;
    event.stopPropagation();
    if(wide) setWide(false);
    else close();
  }},
    h("style",null,benchStyles),
    h("header",{className:"lab-title"},back && tool("back","Back to conversation",back),h("strong",null,title),crumb,
      views.length>1 && h("nav",{"aria-label":"Views"},views.map(v=>h("button",{key:v,type:"button","aria-pressed":v===view,onClick:()=>{setWide(false);change?.(v)}},v)))),
    h("div",{className:"lab-tools"},tools,h("span",{className:"lab-grow"}),controls),
    h("div",{className:"lab-canvas tack-canvas"},
      nodes.length ? h(Diagram,{key:view,nodes,edges,open,selected,zoom}) :
        h("div",{className:"lab-empty",role:"status"},empty),
      nodes.length>0 && h("div",{className:"lab-foot"},foot,h("span",{className:"lab-grow"}),
        h("button",{type:"button","aria-label":"Zoom out",disabled:zoom<=.6,onClick:()=>setZoom(z=>Math.max(.6,z-.1))},"−"),
        h("output",null,Math.round(zoom*100)+"%"),
        h("button",{type:"button","aria-label":"Zoom in",disabled:zoom>=2,onClick:()=>setZoom(z=>Math.min(2,z+.1))},"+"),
        tool("refresh","Reset zoom",()=>setZoom(1))),
      drawer && h("aside",{className:"tack-detail","data-full":wide||undefined,"aria-label":"Details"},
        h("header",null,h("b",null,caption),
          tool(wide?"restore":"expand",wide?"Restore card":"Expand details",()=>setWide(!wide)),
          tool("close","Close details",()=>{setWide(false); close()})),
        h("div",{className:"tack-detail-body"},drawer))),
    summary && h("div",{className:"lab-summary"},summary));
}

function summaryLine(name,text,meta,label,onClick) {
  return h(React.Fragment,null,h("div",{className:"lab-context"},h("b",null,name),text && h("p",null,text),meta && h("small",null,meta)),
    label && h("button",{className:"lab-link",onClick},label+"  →"));
}
function useJournal(url,revision) {
  const [state,set]=useState({});
  useEffect(()=>{
    if(!url)return;
    const ctrl=new AbortController();
    fetch(url,{signal:ctrl.signal,cache:"no-store"}).then(async r=>{
      const json=await r.json();
      if(!r.ok)throw new Error(json.error||"Could not load journal");
      if(!ctrl.signal.aborted)set({url,data:json});
    }).catch(e=>{if(!ctrl.signal.aborted)set({url,error:e.message})});
    return ()=>ctrl.abort();
  },[url,revision]);
  return url && state.url===url ? state : {};
}

function WorkflowView({title,crumb,journal,empty,details,summary,actions,back,meta,extra,views,view,change}) {
  const [focus,setFocus]=useState(null);
  const [expanded,expand]=useState(false);
  const [local,setLocal]=useState("Workflow");
  const mode=view||local;
  const docs=journal?.docs || [];
  const graph=journalGraph(journal);
  const knowledge=mode==="Knowledge";
  const assets=journal?.assets || [];
  const artifacts=mode==="Assets";
  const tasks=artifacts ? assets.map(a=>({id:a.id,label:a.title,cls:"Asset",meta:a.execution,detail:[a.id,a.execution,a.task].filter(Boolean).join("  /  ")})) : knowledge ? docs.map(d=>({id:d.file,label:d.file,cls:d.cls||"Note",detail:d.body})) : graph.nodes;
  const ids=new Set(tasks.map(n=>n.id));
  const available=knowledge ? docs.flatMap(d=>(d.links||[]).filter(l=>ids.has(l.target)).map(l=>({from:d.file,to:l.target,role:l.role}))) : artifacts?[]:graph.edges;
  const tree=backbone(tasks,available);
  const layers=new Map();
  for(const edge of tree)layers.set(edge.to,(layers.get(edge.from)||0)+1);
  const rows=new Map();
  const nodes=tasks.map((task,i)=>{
    const col=tree.length ? layers.get(task.id)||0 : i;
    const row=rows.get(col)||0;rows.set(col,row+1);
    return {...task,x:10+col*234,y:8+row*148,w:183,h:108};
  });
  const current=nodes.find(n=>n.id===focus);
  const edges=expanded ? available : [...tree,...available.filter(e=>!tree.includes(e)&&(e.from===focus||e.to===focus))];
  const active=nodes.find(n=>["failed","running"].includes(n.status)) || nodes.at(-1);
  return h(Bench,{title,crumb,back,views:views || ["Workflow",...(docs.length||title!=="Compute"?["Knowledge"]:[]),...(title==="Taskforge"?["Assets"]:[])],view:mode,
    change:v=>{setFocus(null);setLocal(v);change?.(v)},tools:h("b",null,meta),nodes,edges,open:n=>setFocus(n.id),selected:focus,
    controls:h(React.Fragment,null,available.length>tree.length && action(expanded?"Hide links":"Show links",()=>expand(!expanded)),actions,!knowledge&&!artifacts&&details && action("Details",()=>setFocus(true))),
    foot:nodes.length ? nodes.length+" "+(artifacts?"asset":knowledge?"document":title==="Compute"&&!journal?.links?"job":"task")+(nodes.length===1?"":"s")+(edges.length?"  /  "+edges.length+" links":"") : null,
    empty:knowledge?"No knowledge documents recorded for this run.":artifacts?"No package assets recorded for this run.":empty||"No tasks recorded for this execution.",
    summary:knowledge||artifacts ? active && summaryLine(active.label,active.cls,journal?.run,"Open workflow",()=>{setFocus(null);setLocal("Workflow");change?.("Workflow")}) : summary|| (active && summaryLine(active.label,active.detail,active.status,"Inspect",()=>setFocus(active.id))),
    close:()=>setFocus(null),caption:current?.label||title,
    drawer:focus && h("div",{className:"lab-pad"},
      current && h(Badge,{node:current}),
      current?.detail && h("pre",null,current.detail),
      current?.task && h("dl",null,[["Executor",current.task.executor],["Started",current.task.started_at],["Finished",current.task.finished_at]]
        .filter(([,value])=>typeof value==="string").map(([key,value])=>h(React.Fragment,{key},h("dt",null,key),h("dd",null,value)))),
      !knowledge&&!artifacts&&details,extra,
      current?.task && journal?.links && h("details",null,h("summary",null,"Journal record"),h("pre",null,JSON.stringify(current.task,null,2))))});
}
