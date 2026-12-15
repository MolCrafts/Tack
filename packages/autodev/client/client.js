import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("autodev", "Autodev", View, {
  order: 12,
  description: "This session’s runs, waves, phases and items",
  activate(ctx) {
    if (location.hash === "#autodev") setTimeout(() => ctx.layout.selectPanel("tack-autodev"), 0);
  },
});
