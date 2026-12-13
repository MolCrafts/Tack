// Append the shared plugin viewer to a plugin's built browser client.
// Run from a plugin package after `rslib build` (its npm build script does):
//   node ../../scripts/plugin-viewers/build.mjs <autodev|research-jobs|superagent|taskforge|compute>
// It concatenates panel.js and workbench.js into lib/client.js and, when a Molab
// web checkout is found (MOLAB_WEB_ROOT, default ../molab/apps/web beside Tack),
// bundles Molab's FlowGram document builder and knowledge palette, plus the full
// FlowGram / Knowledge viewer for autodev and research-jobs. Without a checkout
// the panels fall back to their own layout and no full-graph viewer.
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {resolve} from "node:path";
const plugin = process.argv[2];
if (!["autodev", "research-jobs", "superagent", "taskforge", "compute"].includes(plugin)) throw new Error("Unknown plugin");
const asset = name => resolve(import.meta.dirname, name);
function install(viewerSource, parser = "") {
  const client = readFileSync("client/client.js", "utf8");
  const panel = readFileSync(asset("panel.js"), "utf8");
  const code = [panel, readFileSync(asset("workbench.js"),"utf8"), model, "const viewerSource = " + JSON.stringify(viewerSource) + ";", parser].join("\n");
  writeFileSync("lib/client.js", client.replace("/* Plugin viewer */", () => code));
}
let model = "const graphModel = {};";
const web=resolve(process.env.MOLAB_WEB_ROOT || "../../../molab/apps/web");
if(!existsSync(web+"/src/plugins/workflow/flowgram-canvas-impl.tsx")){
  console.warn("Molab web checkout unavailable. Set MOLAB_WEB_ROOT to include the workflow viewer.");
  install(null);
  process.exit(0);
}
const requireWeb=createRequire(web+"/package.json");
const {build}=requireWeb("esbuild");
// Share the canonical document builder and knowledge palette without loading
// another copy of React in every DSH slot.
const projection = await build({
  stdin:{contents:`export {buildFlowgramDocument} from "@/plugins/workflow/flowgram-document";
    export {MAP_CLASS_COLORS} from "@/plugins/knowledge/graph-colors";`,resolveDir:web},
  alias:{"@":web+"/src"},bundle:true,write:false,minify:true,format:"iife",globalName:"graphModel",
});
model = projection.outputFiles[0].text;
if (!["autodev","research-jobs"].includes(plugin)) {
  install(null);
  process.exit(0);
}
const result=await build({
  entryPoints:[asset(plugin+".jsx")],outdir:"lib/viewer",write:false,
  bundle:true,minify:true,jsx:"automatic",platform:"browser",
  define:{"process.env.NODE_ENV":'"production"'},
  plugins:[{name:"tack-knowledge-queries",setup(builder){
    builder.onResolve({filter:/^\.\/queries$/},({importer})=>{
      if(/plugins\/knowledge\/(KnowledgeRelations|research-ui)\.tsx$/.test(importer))
        return {path:asset("queries.js")};
    });
  }}],
  alias:{"@":web+"/src"},nodePaths:[web+"/node_modules",resolve(web,"../../node_modules")],
  tsconfigRaw:{compilerOptions:{experimentalDecorators:true,useDefineForClassFields:false}},
});
const source=ext=>result.outputFiles.find(f=>f.path.endsWith(ext)).text;
const html='<!DOCTYPE html><meta charset=utf-8><style>html,body,#viewer{height:100%;margin:0;overflow:hidden}'+source(".css")+'</style><div id="viewer"></div><script>'+source(".js").replace(/<\/script/gi,"<\\/script")+'</script>';
let parser = "";
if (plugin === "research-jobs") {
  const yaml = await build({
    stdin:{contents:'import {parse} from "yaml";export const parseFields=src=>parse(src,{schema:"core",maxAliasCount:20});',resolveDir:process.cwd()},
    bundle:true,minify:true,write:false,platform:"browser",format:"iife",globalName:"noteParser",
  });
  parser = yaml.outputFiles[0].text + "\nconst {parseFields}=noteParser;";
}
install(html,parser);
