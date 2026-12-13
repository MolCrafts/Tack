// Full FlowGram viewer for the Autodev panel, bundled by build.mjs from a Molab web checkout.
// This entry is bundled against the installed Molab web checkout. The iframe
// isolates its Fluent provider and editor CSS from the DSH document.
import {createRoot} from "react-dom/client";
import {FluentProvider,webLightTheme,webDarkTheme} from "@fluentui/react-components";
import {FlowgramCanvas} from "@/plugins/workflow/flowgram-canvas-impl";
import {buildFlowgramDocument} from "@/plugins/workflow/flowgram-document";

const root=createRoot(document.getElementById("viewer"));
const send=(id)=>parent.postMessage({task:id},window.origin);
window.addEventListener("message",event=>{
  if(event.source!==parent || event.origin!==window.origin || !event.data?.graph) return;
  const doc = buildFlowgramDocument(event.data.graph);
  root.render(<FluentProvider theme={event.data.dark?webDarkTheme:webLightTheme} style={{height:"100%"}}>
    <FlowgramCanvas key={JSON.stringify(event.data.graph)} document={doc} onNodeClick={send}/>
  </FluentProvider>);
});
