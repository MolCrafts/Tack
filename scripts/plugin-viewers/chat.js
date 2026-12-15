// Render the host conversation inside a fullscreen tab. Bundled by build.mjs.
/** The transcript only: the chat view of the session, fixed. */
function ChatView({ renderSlot }) {
  return renderSlot("conversation.session", { view: "chat" });
}
export function ChatDock({ useSession, useConversation, renderFactorySlot }) {
  const session = useSession((value) => value);
  const live = useConversation((value) => value).activeTargets.size > 0 || !session.blank || session.running;
  return React.createElement(
    "div",
    { className: "tack-chat-content", "data-blank": !live || undefined },
    renderFactorySlot(
      "conversation.content",
      { variant: "embedded", phase: live || session.openState === "open" ? "active" : "settling", hero: false },
      { slots: { views: ChatView } },
    ),
  );
}

// Keep the tab mounted as DSH switches between docked and fullscreen modes.
export function togglePluginFullscreen(sidebar, event) {
  const target = sidebar.commandTarget(event.currentTarget);
  if (target) sidebar.toggleFullscreen(target);
}
