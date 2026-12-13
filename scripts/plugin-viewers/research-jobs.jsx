// Full Knowledge / FlowGram viewer for the Research panel, bundled by build.mjs from a Molab web checkout.
// This entry is bundled against the installed Molab web checkout. The iframe
// isolates its Fluent provider and editor CSS from the DSH document.
import {createRoot} from "react-dom/client";
import {FluentProvider,webLightTheme,webDarkTheme} from "@fluentui/react-components";
import {QueryClient,QueryClientProvider} from "@tanstack/react-query";
import {MemoryRouter,useLocation} from "react-router-dom";
import {useEffect,useMemo} from "react";
import {KnowledgeRelations} from "@/plugins/knowledge/KnowledgeRelations";
import {knowledgeGraphQueryOptions,knowledgeNoteQueryOptions} from "./queries";
import {knowledgePath} from "@/app/entities/paths";

const snapshot={projects:[{id:"project",path:"",name:"Project"}],runs:[],experiments:[],workflows:[],assets:[],datasets:[],files:[],sessions:[],models:[]};
function Knowledge({graph}) {
  const {pathname,key}=useLocation();
  const client=useMemo(()=>{
    // Tack owns authentication. The embedded renderer only reads this snapshot.
    const cache=new QueryClient({defaultOptions:{queries:{enabled:graph.remote,retry:false}}});
    cache.setQueryData(knowledgeGraphQueryOptions().queryKey,{nodes:graph.nodes,edges:graph.edges});
    for(const note of graph.notes) {
      const {queryKey}=knowledgeNoteQueryOptions(note.relPath);
      if(!graph.remote) cache.setQueryData(queryKey,note);
    }
    return cache;
  },[graph]);
  useEffect(()=>{
    const target=graph.nodes.find(n=>knowledgePath(n.relPath)===pathname);
    if(target)send(target.relPath);
  },[key,pathname]);
  return <QueryClientProvider client={client}>
    <KnowledgeRelations snapshot={snapshot} selection={{objectType:"project",objectId:"project"}}/>
  </QueryClientProvider>;
}

const root=createRoot(document.getElementById("viewer"));
const send=(id)=>parent.postMessage({task:id},window.origin);
window.addEventListener("message",event=>{
  if(event.source!==parent || event.origin!==window.origin || !event.data?.graph) return;
  root.render(<FluentProvider theme={event.data.dark?webDarkTheme:webLightTheme} style={{height:"100%"}}>
    <MemoryRouter><Knowledge graph={event.data.graph}/></MemoryRouter>
  </FluentProvider>);
});
