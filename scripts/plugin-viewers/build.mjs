// Append the shared plugin viewer to a plugin's built browser client.
// Run from a plugin package after `rslib build` (its npm build script does):
//   node ../../scripts/plugin-viewers/build.mjs <research|autodev|superagent|taskforge|compute>
// It adds the shared chat and viewer code required by each client and, when a Molab
// web checkout is found (MOLAB_WEB_ROOT, default ../molab/apps/web beside Tack),
// bundles the document builder and palette for Compute and Taskforge, or the
// full FlowGram viewer for Autodev and Superagent. Without a checkout, the
// panels still show their local graph or step list.
import {build as bundle} from "esbuild";
import {existsSync,readFileSync,writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {resolve} from "node:path";
const plugin = process.argv[2];
if (!["research", "autodev", "superagent", "taskforge", "compute"].includes(plugin)) throw new Error("Unknown plugin");
const asset = name => resolve(import.meta.dirname, name);
const client = readFileSync("client/client.js", "utf8");
const chat = readFileSync(asset("chat.js"), "utf8");
const workbench = plugin === "compute" || plugin === "taskforge";
function install(viewerSource) {
  const panel = readFileSync(asset("panel.js"), "utf8");
  const surfaces = workbench ? [readFileSync(asset("workbench.js"), "utf8"), model] : [];
  const code = [panel, ...surfaces, "const viewerSource = " + JSON.stringify(viewerSource) + ";"].join("\n");
  writeFileSync("lib/client.js", client.replace("/* Plugin chat */", () => chat).replace("/* Plugin viewer */", () => code));
}
if (plugin === "research") {
  // Run inside the host factory so JSX uses the session's React instance.
  const viewer = await bundle({
    entryPoints: ["client/view.jsx"], bundle: true, write: false, format: "iife",
    globalName: "Viewer", loader: { ".css": "text" }, target: "es2023",
  });
  writeFileSync("lib/client.js", client.replace("/* Plugin chat */", () => chat)
    .replace("/* Plugin viewer */", () => viewer.outputFiles[0].text));
  process.exit(0);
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
if (workbench) {
  const projection = await build({
    stdin:{contents:`export {buildFlowgramDocument} from "@/plugins/workflow/flowgram-document";
      export {MAP_CLASS_COLORS} from "@/plugins/knowledge/graph-colors";`,resolveDir:web},
    alias:{"@":web+"/src"},bundle:true,write:false,minify:true,format:"iife",globalName:"graphModel",
  });
  model = projection.outputFiles[0].text;
  install(null);
  process.exit(0);
}
const result=await build({
  entryPoints:[asset("flowgram.jsx")],outdir:"lib/viewer",write:false,
  bundle:true,minify:true,jsx:"automatic",platform:"browser",
  define:{"process.env.NODE_ENV":'"production"'},
  alias:{"@":web+"/src"},nodePaths:[web+"/node_modules",resolve(web,"../../node_modules")],
  tsconfigRaw:{compilerOptions:{experimentalDecorators:true,useDefineForClassFields:false}},
});
const source=ext=>result.outputFiles.find(f=>f.path.endsWith(ext)).text;
const html='<!DOCTYPE html><meta charset=utf-8><style>html,body,#viewer{height:100%;margin:0;overflow:hidden}'+source(".css")+'</style><div id="viewer"></div><script>'+source(".js").replace(/<\/script/gi,"<\\/script")+'</script>';
install(html);
