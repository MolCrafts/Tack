// Register a session tab and optional main panel. Bundled by build.mjs.
import { Icon } from "./parts.jsx";
import { ChatDock, togglePluginFullscreen } from "./chat.js";

/**
 * @param {string} kind
 * @param {string} title
 * @param {any} View
 * @param {{ order?: number, description?: string, activate?: (...args: any[]) => any }} [options]
 */
export function plugin(kind, title, View, { order, description, activate } = {}) {
  const id = "@tack/" + kind,
    key = "tack-" + kind,
    chat = "tack." + kind + ".chat",
    panel = "tack." + kind + ".panel";
  const mark = () => <Icon name={kind} />;
  function Tab({ sessionId, useProjection, useInput, inputActions, focusComposer, useTabInfo, renderSlot, toggle }) {
    const tasks = useProjection("tackTasks");
    const { sidebar: { fullscreen: full }, tab } = useTabInfo();
    return (
      <View
        key={sessionId}
        sessionId={sessionId}
        useInput={useInput}
        inputActions={inputActions}
        focusComposer={focusComposer}
        revision={tasks}
        tabActions={tab.actions}
        full={full}
        toggle={toggle}
        chat={full && renderSlot(chat, {})}
      />
    );
  }
  function Main({ useSessions, inputActions, back }) {
    const sessionId = useSessions((list) => Object.values(list.byId).find((s) => s.retainedBy?.mainView > 0)?.id);
    return <View key={sessionId} sessionId={sessionId} inputActions={inputActions} full back={back} />;
  }
  return {
    inject: ["sessions", "slots", "layout", "sidebarRight", "sidebarRightTabs"],
    apply(ctx) {
      const slot = (spec, component) => ctx.slots.inject(spec.name, () => ctx.slots.register(spec, component));
      const guide = [
        { id: kind, order: (order ?? 11) + 28, title: () => title, description: () => description, icon: mark },
      ];
      ctx.effect(
        () => ctx.sidebarRightTabs.register({ id, kind, priority: "extension", title: () => title, guide }),
        key + ": tab type",
      );
      slot(
        {
          name: "sidebar.right.pane.tab",
          key: id,
          children: { [chat]: { kind: "single", scope: "session" } },
          inject: (sessionId) => ({
            toggle: (e) => togglePluginFullscreen(ctx.sidebarRight, e),
            focusComposer: () => {
              const scope = ctx.sessions.scope(sessionId);
              scope.get("conversation").input.for(scope).focus();
            },
          }),
        },
        Tab,
      );
      slot({ name: "sidebar.right.pane.tab.title", key: id }, () => (
        <span className="tack-tab">
          <Icon name={kind} />
          {title}
        </span>
      ));
      slot({ name: chat }, ChatDock);
      if (order) {
        slot({ name: "sidebar.right.tab.menu.item", id: key, order }, ({ tab, dismiss }) =>
          tab.kind === kind ? (
            <button
              type="button"
              className="tack-all"
              onClick={() => {
                dismiss();
                ctx.layout.selectPanel(key);
              }}
            >
              All {title} sessions
            </button>
          ) : null,
        );
        slot({ name: "main", key, children: { [panel]: { kind: "single", scope: "session-maybe" } } }, ({ renderSlot }) =>
          renderSlot(panel, {}),
        );
        slot({ name: panel, inject: () => ({ back: () => ctx.layout.selectPanel(null) }) }, Main);
      }
      activate?.(ctx);
    },
  };
}
