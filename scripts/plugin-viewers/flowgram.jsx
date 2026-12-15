// Full FlowGram viewer for the Autodev and Superagent panes (a run's phases, a task's steps), bundled by build.mjs from a Molab web checkout.
// This entry is bundled against the installed Molab web checkout. The iframe
// isolates its Fluent provider and editor CSS from the DSH document.
//
// A message carries the graph and, optionally, `readouts` keyed by task id
// (Molab's node readout: title, status, selected, execution {elapsed, progress
// {current, total, unit}}) and `focus`, the task to keep in view at a readable zoom.
// Only a new graph rebuilds the canvas; new readouts redraw the node bodies and
// keep the layout.
import {createRoot} from "react-dom/client";
import {FluentProvider,webLightTheme,webDarkTheme} from "@fluentui/react-components";
import {FlowgramCanvas} from "@/plugins/workflow/flowgram-canvas-impl";
import {buildFlowgramDocument} from "@/plugins/workflow/flowgram-document";

const root=createRoot(document.getElementById("viewer"));
const send=(id)=>parent.postMessage({task:id},window.origin);
// Steps read top to bottom, close enough that a whole run fits a sidebar pane.
const LAYOUT={rankdir:"TB",ranksep:18,nodesep:16};
let shown={key:"",doc:null};
window.addEventListener("message",event=>{
  if(event.source!==parent || event.origin!==window.origin || !event.data?.graph) return;
  const key=JSON.stringify(event.data.graph);
  if(key!==shown.key) shown={key,doc:buildFlowgramDocument(event.data.graph)};
  const readouts=event.data.readouts ? new Map(Object.entries(event.data.readouts)) : undefined;
  root.render(<FluentProvider theme={event.data.dark?webDarkTheme:webLightTheme} style={{height:"100%"}}>
    <FlowgramCanvas key={shown.key} document={shown.doc} nodeReadouts={readouts} focus={event.data.focus} layout={LAYOUT} onNodeClick={send}/>
  </FluentProvider>);
});
