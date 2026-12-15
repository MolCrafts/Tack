import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("compute", "Compute", View, { order: 15 });
