import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("footage", "Footage", View, { description: "Every agent and every call", order: 16 });
