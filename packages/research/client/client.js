// Register the Research viewer in the DSH session sidebar.
window.__ModuleLoader__.load({
  id: "@tack/research",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState } = React;
    /* Plugin chat */
    const TAB_ID = "@tack/research";
    const CHAT_SLOT = "tack.research.chat";
    /* Plugin viewer */
    function useSessionRevision(useProjection) {
      const tasks = useProjection("tackTasks");
      const [seen, bump] = useState(0);
      useEffect(() => bump((n) => n + 1), [tasks]);
      return seen;
    }
    function ResearchTab({ sessionId, inputActions, useProjection, useTabInfo, renderSlot, fullScreen }) {
      const seen = useSessionRevision(useProjection);
      const covered = useTabInfo().sidebar.fullscreen;
      return h(Viewer.Research, { key: sessionId, sessionId, inputActions, sessionRevision: seen, chat: covered ? renderSlot(CHAT_SLOT, {}) : null, screen: { full: covered, toggle: fullScreen } });
    }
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

    return {
      inject: ["slots", "sidebarRight", "sidebarRightTabs"],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: "research", priority: "extension", title: () => "Research" }), "tack-research: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID, children: { [CHAT_SLOT]: { kind: "single", scope: "session" } }, inject: () => ({ fullScreen: (event) => togglePluginFullscreen(ctx.sidebarRight, event) }) }, ResearchTab));
        ctx.slots.inject(CHAT_SLOT, () => ctx.slots.register({ name: CHAT_SLOT }, (props) => h(ChatDock, props)));
        ctx.effect(() => openBesideChat(ctx), "tack-research: open beside the chat");
      },
    };
  },
});
