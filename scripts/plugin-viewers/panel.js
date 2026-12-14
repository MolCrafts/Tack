// Shared panel controls for the plugin browser clients (icons and the iframe
// that hosts the full Molab viewer). Not run directly: build.mjs splices it into
// each plugin's lib/client.js.
    const paths = {
      back:"M19 12H5m7-7-7 7 7 7", close:"M6 6l12 12M6 18 18 6",
      refresh:"M20 11a8 8 0 1 0-2 6M20 4v7h-7",
      expand:"M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7",
      restore:"M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6",
    };
    function tool(icon,label,onClick) {
      return h("button",{type:"button",className:"tk-tool",title:label,"aria-label":label,onClick},
        h("svg",{width:18,height:18,viewBox:"0 0 24 24",fill:"none",stroke:"currentColor",strokeWidth:1.8,strokeLinecap:"round",strokeLinejoin:"round","aria-hidden":true},h("path",{d:paths[icon]})));
    }
    // The Molab viewer in an iframe: posts the graph (and the node readouts, keyed
    // by task id, and the task to keep in view) on load, on change and on a theme
    // switch; a node clicked there comes back through `open`, if it is a node of this graph.
    function Viewer({graph,readouts,focus,open,title}) {
      const frame=React.useRef(null);
      const serialized=JSON.stringify(graph);
      const shown=JSON.stringify([readouts ?? null,focus ?? null]);
      const send=()=>frame.current?.contentWindow?.postMessage({graph,readouts,focus,dark:document.body.hasAttribute("data-ds-dark-theme")},location.origin);
      React.useEffect(()=>{
        send();
        const theme=new MutationObserver(send);
        theme.observe(document.body,{attributes:true,attributeFilter:["data-ds-dark-theme"]});
        return ()=>theme.disconnect();
      },[serialized,shown]);
      React.useEffect(()=>{
        const pick=e=>{
          if(e.origin===location.origin && e.source===frame.current?.contentWindow && (graph?.task_configs?.some(n=>n.id===e.data?.task) || graph?.nodes?.some(n=>n.relPath===e.data?.task))) open(e.data.task);
        };
        window.addEventListener("message",pick);
        return ()=>window.removeEventListener("message",pick);
      },[serialized,open]);
      return h("iframe",{title,ref:frame,srcDoc:viewerSource,onLoad:send});
    }
