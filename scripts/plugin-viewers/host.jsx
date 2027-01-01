// Register a session tab and optional main panel. Bundled by build.mjs.
import { Icon } from "./parts.jsx";
import { ChatDock, togglePluginFullscreen } from "./chat.js";
import { read } from "./data.js";
import { query } from "./format.ts";

/**
 * A session that holds runs of a plugin is about them: the plugin's tab opens
 * with it. Once for each session and page load: a tab that was closed stays closed.
 */
function openWithSession({ sidebarRight }, kind, runs) {
  const { mounted, openTabs } = sidebarRight;
  const seen = new Set();
  async function look() {
    const session = mounted.getSnapshot();
    if (session === undefined || seen.has(session)) return;
    seen.add(session);
    const { runs: own = [] } = await read(query(runs, { session })).catch(() => ({}));
    const open = openTabs.getSnapshot().some((tab) => tab.sessionId === session && tab.kind === kind);
    if (own.length > 0 && !open && mounted.getSnapshot() === session) sidebarRight.openTab(kind);
  }
  void look();
  return mounted.subscribe(() => void look());
}

/**
 * @param {string} kind
 * @param {string} title
 * @param {any} View
 * @param {{ order?: number, description?: string, runs?: string, activate?: (...args: any[]) => any }} [options] `runs`: where the plugin lists the runs of a session
 */
export function plugin(kind, title, View, { order, description, runs, activate } = {}) {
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
      if (runs) ctx.effect(() => openWithSession(ctx, kind, runs), key + ": opens with its session");
      activate?.(ctx);
    },
  };
}
