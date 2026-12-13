// The plugin layer's graph-first workbench: knowledge map (macro) and FlowGram
// (micro, left to right, trunk edges by default) over records @tack/lab writes.
// Not run directly: build.mjs splices it into each plugin's lib/client.js.
// Included inside the owning client's factory. All sizing is relative to the slot.
const benchStyles = `
.lab-view{--paper:var(--dsh-bg,#fff);--ink:#20242c;--soft:#fafafa;--muted:#677181;--line:#e6e7eb;--brand:#3157e5;--good:#087659;--bad:#bf3841;--dot:#dde1ea;--wire:#9caabe;
 container:bench / inline-size;isolation:isolate;position:relative;display:flex;flex-direction:column;flex:1;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--paper);color:var(--ink);font-family:var(--font-sans,system-ui,sans-serif);font-size:13px;line-height:1.5}
:is(html.dark,html[data-theme=dark]) .lab-view{--paper:#1a1c21;--ink:#f0f1f4;--soft:#15171b;--muted:#a2abbe;--line:#313743;--brand:#89a2ff;--good:#63c7a4;--bad:#ff8388;--dot:#303541;--wire:#65748b}
.lab-view *{box-sizing:border-box}
.lab-view :is(select,button){font:inherit;cursor:pointer;color:inherit;background:none;border:0;padding:6px 4px;white-space:nowrap}
.lab-view button:hover,.lab-view button[aria-pressed=true],.lab-view button.lab-link{color:var(--brand)}
.lab-view button:focus-visible,.lab-view select:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.lab-view select{max-width:min(32cqw,340px);min-width:60px;text-overflow:ellipsis;font-weight:500}
.lab-view option{background:var(--paper);color:var(--ink)}
.lab-title,.lab-tools,.lab-foot,.lab-summary,.lab-cap{flex:none;display:flex;align-items:center;gap:16px;padding:0 28px;min-width:0;flex-wrap:wrap}
.lab-title{min-height:64px;border-bottom:1px solid var(--line);gap:22px}
.lab-title strong{font-weight:500;font-size:17px;letter-spacing:-.35px;padding-right:25px;border-right:1px solid var(--line)}
.lab-title nav{display:flex;align-self:stretch;gap:18px;color:var(--muted);margin-left:auto}
.lab-title nav button{display:flex;align-items:center;gap:7px;border-bottom:2px solid transparent;border-radius:0;font-weight:500}
.lab-title nav button[aria-pressed=true]{border-color:currentColor}
.lab-tools,.lab-foot{min-height:62px;color:var(--muted);gap:13px;padding-block:8px}
.lab-tools b,.lab-tools select{color:var(--ink)}
.lab-grow{flex:1}
.lab-foot{font-size:12px}
.lab-foot button{font-size:16px;min-width:24px}
.lab-summary{min-height:144px;max-height:28%;overflow:auto;padding-block:20px;border-top:1px solid var(--line)}
.lab-context{flex:1;min-width:min(100%,210px);overflow-wrap:anywhere}
.lab-context b{font-size:15px;font-weight:500}
.lab-context p{margin:10px 0;color:var(--muted);white-space:pre-wrap}
.lab-context small{font-size:12px;color:var(--muted)}
.lab-canvas{display:flex;flex-direction:column;min-height:0;flex:1;background:var(--soft) radial-gradient(var(--dot) .82px,transparent .95px) 0 0/20px 20px}
.lab-canvas.knowledge{background:var(--soft)}
.lab-viewport{overflow:auto;min-height:0;flex:1;display:flex;padding:16px 26px;overscroll-behavior:contain}
.lab-empty{margin:auto;text-align:center;color:var(--muted);max-width:360px;overflow-wrap:anywhere}
.lab-empty b{display:block;color:var(--ink);font-size:16px;font-weight:500;margin-bottom:8px}
.lab-view .lab-node{position:absolute;display:flex;flex-direction:column;align-items:flex-start;justify-content:center;gap:8px;text-align:left;background:var(--paper);border:1px solid var(--wire);border-radius:7px;padding:10px 14px;white-space:normal;font-size:13px;color:var(--ink)}
.lab-view .lab-node b{font-weight:500;font-size:15px;line-height:1.3;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.lab-node small{color:var(--muted);font-size:12px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;max-width:100%}
.lab-node:not(.lab-doc)::before,.lab-node:not(.lab-doc)::after{content:"";position:absolute;top:calc(50% - 5px);width:9px;height:9px;border:2px solid var(--soft);background:var(--wire);border-radius:50%}
.lab-node::before{left:-7px}.lab-node::after{right:-7px}
.lab-view .lab-node:is([data-status=running],[data-status=failed],.lab-doc){background:color-mix(in srgb,var(--tone) 6%,var(--paper));border-color:color-mix(in srgb,var(--tone) 35%,var(--paper))}
.lab-view .lab-node.lab-doc{border-radius:18px;padding-inline:18px}
.lab-view .lab-node:hover,.lab-view .lab-node[aria-pressed=true]{box-shadow:0 0 0 1.5px var(--brand);color:var(--ink)}
.lab-status{display:inline-flex;align-items:center;gap:7px;color:var(--tone);font-weight:500;font-size:12px}
.lab-cap{position:sticky;top:0;min-height:56px;padding-inline:20px;border-bottom:1px solid var(--line);background:var(--paper);z-index:2}
.lab-detail{position:absolute;inset:0 0 0 auto;width:min(490px,100%);background:var(--paper);box-shadow:-10px 0 38px #17263e0d;border-left:1px solid var(--line);overflow:auto;z-index:5;overflow-wrap:anywhere}
.lab-detail.wide{width:100%;display:flex;flex-direction:column}
.lab-detail button{max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:left}
.lab-detail details{margin-block:18px;border-top:1px solid var(--line);padding-top:12px}
.lab-detail summary{cursor:pointer;color:var(--muted)}
.lab-detail dl{display:grid;grid-template-columns:auto 1fr;gap:7px 18px;margin-block:16px}
.lab-detail dt{color:var(--muted)}.lab-detail dd{margin:0}
.lab-detail pre{max-width:100%;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
.lab-pad{padding:20px}
.lab-view .lab-detail :is(.tcp-job,.ttf-card,.twf-card,.trj-card){border:0;padding:0}
.lab-view .lab-detail button{color:var(--brand)}
.lab-view .lab-detail :is(.is-danger,.twf-error){color:var(--bad)}
.lab-view .lab-detail button.is-primary{color:white;background:#3157e5;padding:6px 12px}
@container bench (max-width:760px){
 .lab-title,.lab-tools,.lab-foot,.lab-summary{padding-inline:17px;gap:9px}
 .lab-title{min-height:54px;padding-block:5px}.lab-title strong{font-size:15px;padding-right:12px}
 .lab-title nav{gap:9px}.lab-title nav button{font-size:12px}.lab-title nav svg{display:none}
 .lab-tools,.lab-foot{min-height:46px}.lab-summary{min-height:115px}.lab-viewport{padding:12px 16px}
 .lab-view select{max-width:42cqw}
}
@container bench (max-width:440px){
 .lab-title nav{width:100%;margin:0;justify-content:space-around}.lab-title{padding-top:12px;padding-bottom:0}
 .lab-tools,.lab-foot{gap:5px;font-size:12px}.lab-context b{font-size:14px}.lab-summary{padding-block:12px}
}`;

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
  return h("div",{ref,className:"lab-viewport",tabIndex:0},
    h("div",{style:{margin:"auto",flex:"none",width:width*scale,height:height*scale}},
      h("div",{style:{position:"relative",width,height,transform:"scale("+scale+")",transformOrigin:"top left"}},
        h("svg",{width,height,style:{position:"absolute",overflow:"visible"}},edges.map(({from,to,role},i)=>{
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
  summary,caption,drawer,close,wide,foot,controls,back}) {
  const [zoom,setZoom]=useState(1);
  useEffect(()=>{
    if(!drawer)return;
    const key=e=>{if(e.key==="Escape")close()};
    window.addEventListener("keydown",key);
    return ()=>window.removeEventListener("keydown",key);
  },[!!drawer,close]);
  const icons={Knowledge:"M10 5L4 16h12L10 5M8 3h4v4H8zM2 14h4v4H2zm12 0h4v4h-4z",Workflow:"M2 7h5v6H2zm11 0h5v6h-5zM7 10h6",Assets:"M2 6l8-4 8 4v8l-8 4-8-4zM2 6l8 4 8-4m-8 4v8"};
  return h("section",{className:"lab-view","aria-label":title},
    h("style",null,benchStyles),
    h("div",{className:"lab-title"},h("strong",null,back?h("button",{onClick:back,title:"Back to conversation"},title):title),crumb,
      h("nav",null,views.map(v=>h("button",{key:v,"aria-pressed":v===view,onClick:()=>change?.(v)},
        icons[v]&&h("svg",{width:16,height:16,viewBox:"0 0 20 20",fill:"none",stroke:"currentColor",strokeWidth:1.4},h("path",{d:icons[v]})),v)))),
    h("div",{className:"lab-canvas"+(view==="Knowledge"?" knowledge":"")},
      h("div",{className:"lab-tools"},tools,h("span",{className:"lab-grow"}),controls),
      nodes.length ? h(Diagram,{key:view,nodes,edges,open,selected,zoom}) :
        h("div",{className:"lab-empty",role:"status"},empty),
      h("div",{className:"lab-foot"},foot,h("span",{className:"lab-grow"}),
        nodes.length>0 && h(React.Fragment,null,action("−",()=>setZoom(z=>Math.max(.55,z-.1))),h("span",null,Math.round(zoom*100)+"%"),action("+",()=>setZoom(z=>Math.min(2,z+.1))),tool("refresh","Fit view",()=>setZoom(1))))),
    summary && h("div",{className:"lab-summary"},summary),
    drawer && h("aside",{className:"lab-detail"+(wide?" wide":""),"aria-label":"Details"},
      h("div",{className:"lab-cap"},h("b",null,caption),h("span",{className:"lab-grow"}),tool("close","Close",close)),drawer));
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
    summary:knowledge||artifacts ? active && summaryLine(active.label,active.cls,journal?.run,"Open workflow",()=>{setFocus(null);setLocal("Workflow")}) : summary|| (active && summaryLine(active.label,active.detail,active.status,"Inspect",()=>setFocus(active.id))),
    close:()=>setFocus(null),caption:current?.label||title,
    drawer:focus && h("div",{className:"lab-pad"},
      current && h(Badge,{node:current}),
      current?.detail && h("pre",null,current.detail),
      current?.task && h("dl",null,[["Executor",current.task.executor],["Started",current.task.started_at],["Finished",current.task.finished_at]]
        .filter(([,value])=>typeof value==="string").map(([key,value])=>h(React.Fragment,{key},h("dt",null,key),h("dd",null,value)))),
      !knowledge&&!artifacts&&details,extra,
      current?.task && journal?.links && h("details",null,h("summary",null,"Journal record"),h("pre",null,JSON.stringify(current.task,null,2))))});
}
