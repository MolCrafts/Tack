import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("superagent", "Superagent", View, { order: 13, description: "GitHub CI fixes, reviews and replies" });
