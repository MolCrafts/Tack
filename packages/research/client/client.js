import { registerRuns } from "./run.jsx";
import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import { Research } from "./view.jsx";
export default plugin("research", "Research", Research, { activate: registerRuns, description: "Knowledge and runs in molab" });
