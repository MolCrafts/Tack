import { plugin } from "../../../scripts/plugin-viewers/host.jsx";
import { Research } from "./view.jsx";
/**
 * Research lives beside the chat: every session this host opens shows the
 * Research tab, from its first message, not only once it starts compute.
 * Each visit opens it again (closed, it stays closed until the next visit).
 */
function openBesideChat(ctx) {
  let last;
  const open = () => {
    const sessionId = ctx.sidebarRight.mounted.getSnapshot();
    if (sessionId === last) return;
    last = sessionId;
    // `mounted` changes before React renders the session's sidebar seat: open after that commit.
    if (sessionId !== undefined) setTimeout(() => ctx.sidebarRight.openTab("research", { params: { sessionId } }), 0);
  };
  open();
  return ctx.sidebarRight.mounted.subscribe(open);
}

export default plugin("research", "Research", Research, {
  activate(ctx) {
    ctx.effect(() => openBesideChat(ctx), "tack-research: open beside the chat");
  },
});
