import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import View from "./view.jsx";

export default plugin("hone", "Hone", View, {
  order: 13,
  description: "Speedup frontier, shared board and verifier",
  runs: "api/tack/hone",
  activate(ctx) {
    if (location.hash === "#hone") setTimeout(() => ctx.layout.selectPanel("tack-hone"), 0);
  },
});
