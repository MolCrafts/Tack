import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("autodev", "Autodev", View, {
  order: 12,
  description: "Runs, waves and items in this session",
  activate(ctx) {
    if (location.hash === "#autodev") setTimeout(() => ctx.layout.selectPanel("tack-autodev"), 0);
  },
});
