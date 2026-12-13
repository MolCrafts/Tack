// Replaces Molab's knowledge queries inside the bundled viewer (see build.mjs).
// Resolve Molab's Knowledge renderer reads against the authenticated Tack
// endpoint. Workspace snapshots seed the same keys without issuing HTTP reads.
import {queryOptions,useQuery} from "@tanstack/react-query";
export const knowledgeGraphQueryOptions=()=>queryOptions({
  queryKey:["knowledge","graph"],enabled:false,staleTime:Infinity,
});
export const knowledgeNoteQueryOptions=(path)=>queryOptions({
  queryKey:["knowledge","note",path],staleTime:Infinity,
  queryFn:async({signal})=>{
    const url=new URL("api/tack/research",document.baseURI);
    url.search=new URLSearchParams({notes:"1",path}).toString();
    const response=await fetch(url,{signal,cache:"no-store"});
    if(!response.ok) throw new Error("Could not load knowledge document");
    return {relPath:path,fields:{},links:[],cards:[],...await response.json()};
  },
});
export const useKnowledgeNoteQuery=(path)=>useQuery(knowledgeNoteQueryOptions(path));
