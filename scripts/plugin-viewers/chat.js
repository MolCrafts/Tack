// Render the host conversation inside a fullscreen tab. Bundled by build.mjs.
import { Icon } from "./parts.jsx";
/** The transcript only: the chat view of the session, fixed. */
function ChatView({ renderSlot }) {
  return renderSlot("conversation.session", { view: "chat" });
}
function Collapsed() {
  return null;
}
export function ChatDock({ useChat, useSession, useConversation, renderFactorySlot }) {
  const session = useSession((value) => value);
  const live = useConversation((value) => value).activeTargets.size > 0 || !session.blank || session.running;
  const [expanded, expand] = React.useState(false);
  const reply = useChat((chat) => chat.navigation.items().findLast((turn) => turn.response)?.response);
  const h = React.createElement;
  return h(
    "div",
    { className: "tack-chat-content", "data-blank": !live || undefined, "data-expanded": expanded || undefined },
    live &&
      h(
        "button",
        {
          className: "tv-reply",
          "aria-expanded": expanded,
          "aria-label": expanded ? "Collapse conversation" : "Expand conversation",
          onClick: () => expand(!expanded),
        },
        h("span", { className: "tv-clip" }, reply || "Conversation"),
        h(Icon, { name: "chevron-down" }),
      ),
    renderFactorySlot(
      "conversation.content",
      { variant: "embedded", phase: live || session.openState === "open" ? "active" : "settling", hero: false },
      { slots: { views: expanded ? ChatView : Collapsed } },
    ),
  );
}

// Keep the tab mounted as DSH switches between docked and fullscreen modes.
export function togglePluginFullscreen(sidebar, event) {
  const target = sidebar.commandTarget(event.currentTarget);
  if (target) sidebar.toggleFullscreen(target);
}
