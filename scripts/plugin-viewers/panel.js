// Shared panel chrome for the plugin browser clients (icons, header, the iframe
// that hosts the full Molab viewer). Not run directly: build.mjs splices it into
// each plugin's lib/client.js.
    const paths = {
      back:"M19 12H5m7-7-7 7 7 7", close:"M6 6l12 12M6 18 18 6",
      refresh:"M20 11a8 8 0 1 0-2 6M20 4v7h-7",
      files:"M3 6h6l2 2h10v12H3zM3 6V4h7l2 2h7v2",
      logs:"M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
      add:"M5 12h14M12 5v14",
    };
    function tool(icon,label,onClick,primary=false) {
      return h("button",{type:"button",className:"tk-tool"+(primary?" primary":""),title:label,"aria-label":label,onClick},
        h("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.8,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},h("path",{d:paths[icon]})));
    }
    const workspaceStyles = `
.tk-space {--paper:#fff;--edge:#e4e6eb;--muted:#657085;--accent:#3756d8;display:flex;flex:1;min-height:0;flex-direction:column;position:relative;background:var(--paper);color:#18212e}
html.dark .tk-space,html[data-theme="dark"] .tk-space{--paper:#1a1d23;--edge:#383e49;--muted:#acb6c9;color:#edf1fa}
.tk-bar,.tk-foot,.tk-cap{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:14px 20px;border-bottom:1px solid var(--edge)}
.tk-bar strong{font-size:16px;letter-spacing:-.3px}
.tk-bar select,.tk-cap select{font:inherit;min-width:0;max-width:min(36vw,330px);color:inherit;background:var(--paper);border:1px solid var(--edge);border-radius:8px;padding:7px;cursor:pointer;text-overflow:ellipsis}
.tk-space .tk-tool{border:1px solid var(--edge);border-radius:9px;display:grid;place-items:center;width:34px;height:34px;background:transparent;cursor:pointer;color:inherit;padding:0}
.tk-space .tk-tool.primary,.tk-space .tk-tool:hover{background:var(--accent);color:white;border-color:transparent}
.tk-view{display:flex;flex:1;min-height:0;position:relative;background:var(--paper)}
.tk-view iframe{border:0;position:absolute;inset:0;width:100%;height:100%}
.tk-foot{border-top:1px solid var(--edge);border-bottom:0;color:var(--muted);font-size:12px;font-variant-numeric:tabular-nums}
.tk-track{display:flex;flex:1;gap:4px;min-width:100px;max-width:400px}
.tk-space .tk-mark{padding:8px 0;border:0;background:none;flex:1;cursor:pointer}
.tk-mark i{display:block;height:6px;background:var(--edge);border-radius:4px}
.tk-mark:hover i{transform:scaleY(1.6)}
.tk-drawer{position:absolute;right:0;top:0;bottom:0;width:min(500px,100%);background:var(--paper);box-shadow:-12px 0 40px #16284412;border-left:1px solid var(--edge);overflow:auto;z-index:2}
.tk-cap{position:sticky;top:0;background:var(--paper);z-index:1}
.tk-pad{padding:18px}
.tk-fill{flex:1}
.tk-empty{margin:auto;padding:28px;text-align:center;color:var(--muted)}
@media(max-width:650px){.tk-bar,.tk-foot{padding:8px;gap:6px}.tk-bar select{max-width:42vw}.tk-bar strong{font-size:14px}}
`;
    function Workspace({title,back,controls,actions,graph,open,detail,close,caption,empty,summary}) {
      const frame=React.useRef(null);
      const serialized=JSON.stringify(graph);
      const nodes=graph?.task_configs || [];
      const send=()=>frame.current?.contentWindow?.postMessage({graph,dark:document.documentElement.matches('.dark,[data-theme="dark"]')},location.origin);
      React.useEffect(()=>{
        send();
        const theme=new MutationObserver(send);
        theme.observe(document.documentElement,{attributes:true,attributeFilter:["class","data-theme"]});
        return ()=>theme.disconnect();
      },[serialized]);
      React.useEffect(()=>{
        const pick=e=>{
          if(e.origin===location.origin && e.source===frame.current?.contentWindow && (nodes.some(n=>n.id===e.data?.task) || graph?.nodes?.some(n=>n.relPath===e.data?.task))) open(e.data.task);
        };
        const key=e=>{if(e.key==="Escape")close()};
        window.addEventListener("message",pick);
        window.addEventListener("keydown",key);
        return ()=>{window.removeEventListener("message",pick);window.removeEventListener("keydown",key)};
      },[open,close]);
      const colors={completed:"#16976b",blocked:"#dc9022",running:"#4669ee",failed:"#d33e46",cancelled:"#858b99"};
      return h("div",{className:"tk-space"},
        h("style",null,workspaceStyles),
        h("div",{className:"tk-bar"},tool("back","Back",back),h("strong",null,title),controls,h("span",{className:"tk-fill"}),actions),
        h("div",{className:"tk-view"},(nodes.length || graph?.nodes?.length) && viewerSource ?
          h("iframe",{title:graph?.nodes?"Knowledge Map":"Workflow",ref:frame,srcDoc:viewerSource,onLoad:send}) :
          h("div",{className:"tk-empty",role:"status"},(nodes.length || graph?.nodes?.length)?"Molab viewer unavailable":empty),
          detail && h("aside",{className:"tk-drawer","aria-label":"Details"},
            h("div",{className:"tk-cap"},caption,h("span",{className:"tk-fill"}),tool("close","Close",close)),detail)),
        nodes.length>0 && h("div",{className:"tk-foot"},
          h("div",{className:"tk-track"},nodes.map(n=>h("button",{key:n.id,className:"tk-mark",title:n.label+" · "+n.status,"aria-label":n.label+" · "+n.status,onClick:()=>open(n.id)},h("i",{style:{background:colors[n.status]}})))),
          nodes.filter(n=>n.status==="completed").length+" / "+nodes.length,h("span",{className:"tk-fill"}),summary));
    }
