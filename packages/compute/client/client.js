import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("compute", "Compute", View, { description: "Jobs and output for this session", order: 15 });
