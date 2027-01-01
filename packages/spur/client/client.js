import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";
export default plugin("spur", "Spur", View, {
  order: 12,
  description: "Runs, waves and items in this session",
  runs: "api/tack/spur",
  activate(ctx) {
    if (location.hash === "#spur") setTimeout(() => ctx.layout.selectPanel("tack-spur"), 0);
  },
});
