import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("rein", "Rein", View, { order: 13, description: "GitHub reviews and answers" });
