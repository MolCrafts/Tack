import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("taskforge", "Taskforge", View, { description: "Batch items, journals and packages", order: 14 });
