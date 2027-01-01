// Occupants of the public DSH layout, conversation and tab guide slots.
// Implements the @tack/ui Apple-style Shell constitution.
import symbol from "../../../docs/assets/brand/tack-symbol.svg";
import { ContextMenu, Field, Icon, IconButton, Select } from "../../../scripts/plugin-viewers/parts.jsx";
import { useJson } from "../../../scripts/plugin-viewers/data.js";
import parts from "../../../scripts/plugin-viewers/parts.css";
import styles from "./shell.css";

const presets = ["research", "spur", "rein"];
/** Nobody wrote in it yet, and nothing named it: a session that a plugin opened for a run has its title from the start. */
const untouched = (s) => s?.blank && !s.title;
const titleOf = (s) => (untouched(s) ? "New session" : s?.displayTitle || s?.title || "Untitled session");
function useViews(tabs) {
  return React.useSyncExternalStore(
    (listener) => tabs.subscribe(listener),
    () => tabs.guide(),
  );
}
function useWaiting(views) {
  const enabled = (kind) => views.some((v) => v.kind === kind);
  const agent = useJson(enabled("rein") ? "api/rein?waiting=1" : null, null, 5000);
  const forge = useJson(enabled("taskforge") ? "api/tack/taskforge?waiting=1" : null, null, 5000);
  return new Set([...(agent.data?.sessions ?? []), ...(forge.data?.sessions ?? [])]);
}
function relative(time, now) {
  const minutes = Math.floor((now - time) / 60000);
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + " m";
  if (minutes < 1440) return Math.floor(minutes / 60) + " h";
  return new Date(time).toLocaleDateString(
    undefined,
    minutes < 10080 ? { weekday: "short" } : { month: "short", day: "numeric" },
  );
}
function Mark({ size = 44 }) {
  return (
    <span
      aria-hidden="true"
      className="tack-mark"
      style={{ width: size, height: size, maskImage: "url(" + JSON.stringify(symbol) + ")" }}
    />
  );
}
function Sidebar({ collapsed, useWorkspaces, useSessions, useSessionStatus, usePanelInfo, renderSlot, layout, nav, tabs }) {
  const workspaces = useWorkspaces((s) => s),
    list = useSessions((s) => s),
    statuses = useSessionStatus((s) => s),
    panel = usePanelInfo((s) => s.activePanelId);
  const [search, filter] = React.useState(""),
    [manage, setManage] = React.useState(false),
    [wsMenu, setWsMenu] = React.useState(null),
    [now, tick] = React.useState(Date.now);
  const closeWsMenu = React.useCallback(() => setWsMenu(null), []);
  React.useEffect(() => {
    const timer = setInterval(() => tick(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const waiting = useWaiting(useViews(tabs));
  const current = Object.values(list.byId).find((s) => s.retainedBy?.mainView > 0);
  const active = workspaces.items.find((w) => w.sessionIds.includes(current?.id));
  const toggle = () => layout.toggleSidebar();
  const topNav = [
    ["plugins", "Plugins", "plugins"],
    ["schedules", "Automation tasks", "clock"],
  ];
  return (
    <div className="tv tack-sidebar" data-rail={collapsed}>
      <style>{parts + styles}</style>
      {wsMenu && (
        <ContextMenu
          anchor={wsMenu}
          items={[
            {
              label: "New session in " + wsMenu.title,
              icon: "plus",
              action: () => nav.startSession(wsMenu.workspaceId),
            },
          ]}
          close={closeWsMenu}
        />
      )}
      <header className="tack-header">
        {!collapsed && (
          <>
            <Mark size={20} />
            <span className="tv-title">Tack</span>
          </>
        )}
        <IconButton label="New session" icon="new-session" onClick={() => nav.startSession(active?.workspaceId)} />
        <IconButton label={collapsed ? "Open sidebar" : "Collapse sidebar"} icon="panel-left" onClick={toggle} />
      </header>
      {!collapsed && (
        <label className="tack-search">
          <Icon name="search" />
          <Field
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={search}
            onChange={(e) => {
              filter(e.target.value);
              setManage(false);
            }}
          />
        </label>
      )}
      <nav className="tack-nav" aria-label="Workspace views">
        {topNav.map(([id, label, icon]) =>
          collapsed ? (
            <IconButton
              key={id}
              icon={icon}
              label={label}
              aria-pressed={panel === id}
              onClick={() => layout.selectPanel(panel === id ? null : id)}
            />
          ) : (
            <button
              key={id}
              type="button"
              className="tack-nav-item"
              aria-pressed={panel === id}
              onClick={() => layout.selectPanel(panel === id ? null : id)}
            >
              <Icon name={icon} size={15} />
              <span className="tv-clip">{label}</span>
            </button>
          ),
        )}
      </nav>
      {!collapsed && (
        <div className="tack-list">
          {manage
            ? renderSlot("sidebar.workspaces", { wide: true, expandSidebar: toggle })
            : workspaces.items.map((w) => {
                const rows = w.sessionIds
                  .map((id) => list.byId[id])
                  .filter(
                    (s) =>
                      s &&
                      s.origin !== "subagent" &&
                      !workspaces.archivedSessionIds.includes(s.id) &&
                      (!untouched(s) || s === current) &&
                      titleOf(s).toLowerCase().includes(search.trim().toLowerCase()),
                  )
                  .sort((a, b) => b.updatedAt - a.updatedAt);
                if (search && !rows.length) return null;
                return (
                  <section key={w.workspaceId}>
                    <div
                      className="tv-label tv-row"
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setWsMenu({
                          workspaceId: w.workspaceId,
                          title: w.title,
                          label: w.title,
                          trigger: event.currentTarget,
                          x: event.clientX,
                          y: event.clientY,
                        });
                      }}
                    >
                      <Icon name="folder" size={13} />
                      <span className="tv-clip">{w.title}</span>
                      <IconButton
                        icon="plus"
                        label={"New session in " + w.title}
                        onClick={() => nav.startSession(w.workspaceId)}
                      />
                    </div>
                    {rows.map((s) => {
                      const tasks = list.projectionsBySession?.[s.id]?.values?.tackTasks;
                      const activity =
                        waiting.has(s.id) || (tasks?.running && statuses.get(s.id)?.pendingInteraction)
                          ? "warning"
                          : tasks?.running
                            ? "accent"
                            : undefined;
                      const activityLabel =
                        activity === "warning" ? "Needs your input" : activity === "accent" ? "Running" : undefined;
                      return (
                        <button
                          key={s.id}
                          type="button"
                          className="tack-session"
                          aria-current={!panel && s === current}
                          onClick={() => nav.openSession(s.id)}
                        >
                          <i data-tone={activity} role={activityLabel ? "img" : undefined} aria-label={activityLabel}>
                            {activity === "warning" && <Icon name="clock" size={13} stroke={2.2} />}
                          </i>
                          <span className="tv-clip">{titleOf(s)}</span>
                          <time className="tv-meta">{relative(s.updatedAt, now)}</time>
                        </button>
                      );
                    })}
                  </section>
                );
              })}
        </div>
      )}
      <footer className="tv-row">
        {!collapsed && (
          <IconButton icon="folder" label="Manage workspaces" aria-pressed={manage} onClick={() => setManage(!manage)} />
        )}
        <div className="tack-settings">{renderSlot("sidebar.settings", { wide: false })}</div>
      </footer>
    </div>
  );
}
function ComposerChoices({ sessionId, useSession, useSessions, useWorkspaces, nav, agentPresets }) {
  const blank = useSession((s) => s.blank);
  const preset = useSessions((s) => s.byId[sessionId]?.projectionValues?.agentPreset);
  const spaces = useWorkspaces((s) => s.items);
  const workspace = spaces.find((w) => w.sessionIds.includes(sessionId));
  const [options, setOptions] = React.useState([]);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    let current = true;
    agentPresets.list().then((result) => {
      if (current && result.ok) setOptions(result.value.presets);
    });
    return () => {
      current = false;
    };
  }, [agentPresets]);
  async function choose(id) {
    const result = await agentPresets.select(sessionId, id);
    setError(result.ok ? "" : result.error.message);
  }
  const selected = options.find((o) => o.id === preset) ?? options.find((o) => o.isDefault);
  return (
    <div className="tv tack-choices">
      {workspace && (
        <label>
          <Icon name="folder" size={14} />
          {!blank ? (
            <span>{workspace.title}</span>
          ) : (
            <Select aria-label="Workspace" value={workspace.workspaceId} onChange={(e) => nav.openWorkspace(e.target.value)}>
              {spaces.map((w) => (
                <option key={w.workspaceId} value={w.workspaceId}>
                  {w.title}
                </option>
              ))}
            </Select>
          )}
        </label>
      )}
      {selected && (
        <label>
          <Icon name="shield" size={14} />
          {!blank ? (
            <span>{selected.name ?? selected.id}</span>
          ) : (
            <Select aria-label="Agent preset" value={selected.id} onChange={(e) => choose(e.target.value)}>
              {options.map((o) => (
                <option key={o.id} value={o.id} disabled={!!o.broken}>
                  {o.name ?? o.id}
                </option>
              ))}
            </Select>
          )}
        </label>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
function EmptyViews() {
  return <div style={{ flex: 1 }} />;
}
function Conversation({
  sessionId,
  useSession,
  useSessions,
  useWorkspaces,
  useConversation,
  renderFactorySlot,
  nav,
  right,
  tabs,
}) {
  const session = useSession((s) => s),
    summary = useSessions((list) => list.byId[sessionId]),
    active = useConversation((s) => s?.activeTargets.size),
    spaces = useWorkspaces((s) => s);
  const workspace = spaces.items.find((w) => w.sessionIds.includes(sessionId));
  const [moreAnchor, setMoreAnchor] = React.useState(null);
  const closeMore = React.useCallback(() => setMoreAnchor(null), []);
  const views = useViews(tabs);
  const root = React.useRef(null);
  const [beside, setBeside] = React.useState(false);
  React.useLayoutEffect(() => {
    const observer = new ResizeObserver(() => setBeside(right.isExpanded()));
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [right, sessionId]);
  const blank = session?.blank && !active && !session.running && !beside;
  const hero = !sessionId;
  const content = renderFactorySlot(
    "conversation.content",
    {
      variant: "embedded",
      hero,
      phase: hero ? "hero" : session?.openState === "loading" && !summary?.blank ? "settling" : "active",
    },
    session?.blank && !active && !session.running ? { slots: { views: EmptyViews } } : {},
  );
  return (
    <div ref={root} className="tack-conversation">
      {sessionId && (
        <header className="tv tack-header">
          {!blank && (
            <>
              <span className="tv-strong tv-clip">{titleOf(summary)}</span>
              <span className="tv-meta tv-clip">{workspace?.title}</span>
            </>
          )}
          <div className="tack-tools">
            {!blank && (
              <IconButton
                icon="more"
                label="Session actions"
                aria-haspopup="menu"
                aria-expanded={!!moreAnchor}
                onClick={(event) => {
                  if (moreAnchor) return closeMore();
                  const box = event.currentTarget.getBoundingClientRect();
                  setMoreAnchor({ label: "Session actions", trigger: event.currentTarget, x: box.right, y: box.bottom + 4 });
                }}
              />
            )}
            {moreAnchor && (
              <ContextMenu
                anchor={moreAnchor}
                items={[
                  { label: "Fork session", icon: "branch", action: () => nav.forkSession(sessionId) },
                  { label: "Archive session", icon: "close", role: "destructive", action: () => nav.archiveSession(sessionId) },
                ]}
                close={closeMore}
              />
            )}
            {!beside && <IconButton icon="panel-right" label="Open right sidebar" onClick={() => right.toggleExpanded()} />}
          </div>
        </header>
      )}
      {blank ? (
        <div className="tack-new">
          <Mark size={44} />
          <div className="tack-compose">{content}</div>
          <div className="tv tack-presets">
            {presets
              .filter((kind) => views.some((v) => v.kind === kind))
              .map((kind) => (
                <button key={kind} type="button" onClick={() => right.openTab(kind, { params: { sessionId } })}>
                  <Icon name={kind} size={15} />
                  {tabs.get(kind).title()}
                </button>
              ))}
          </div>
        </div>
      ) : (
        content
      )}
    </div>
  );
}
function Guide({ useTabInfo, tabs, right, sessionId }) {
  const { tab } = useTabInfo();
  const open = right.tabsIn(sessionId);
  const entries = useViews(tabs)
    .slice()
    .sort((a, b) => Number(presets.includes(b.kind)) - Number(presets.includes(a.kind)));
  return (
    <div className="tv tack-guide">
      <div className="tack-popup" role="menu" aria-label="Add view">
        {entries.map((entry) => {
          const Glyph = entry.icon;
          return (
            <button
              type="button"
              role="menuitem"
              key={entry.providerId + entry.id}
              onClick={() => tab.actions.openTab(entry.kind, { replaceTab: true })}
            >
              {Glyph ? <Glyph size={16} /> : <Icon name="document" />}
              <span>
                <span className="tv-strong">{entry.title()}</span>
                <span className="tv-meta tv-clip">{entry.description?.()}</span>
              </span>
              {open.some((t) => t.kind === entry.kind) && <Icon name="check" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
export function installShell(ctx) {
  ctx.inject(["remote", "remote.agentPresets", "layout", "uiWorkspace", "sidebarRight", "sidebarRightTabs"], (c) => {
    const inject = () => ({ layout: c.layout, nav: c.uiWorkspace, right: c.sidebarRight, tabs: c.sidebarRightTabs });
    const slot = (name, component, options = {}) =>
      c.slots.inject(name, () => c.slots.register({ name, inject, ...options }, component));
    slot("conversation.input.left", ComposerChoices, {
      id: "tack-choices",
      order: 10,
      inject: () => ({ nav: c.uiWorkspace, agentPresets: c.remote.agentPresets }),
    });
    slot("sidebar", Sidebar, {
      children: Object.fromEntries(
        ["workspaces", "settings", "panellist", "panellist.actions", "footer.action", "toggle.badge"].map((key) => [
          "sidebar." + key,
          { kind: ["workspaces", "settings", "toggle.badge"].includes(key) ? "single" : "list", scope: "root" },
        ]),
      ),
    });
    slot(
      "settings.launcher",
      ({ openSettings }) => <IconButton icon="settings" label="Settings" onClick={() => openSettings()} />,
      { priority: -10 },
    );
    slot("main.conversation", Conversation, { priority: -10 });
    slot("conversation.hero.brand.mark", Mark);
    slot("sidebar.right.tab.guide", Guide, { id: "tack-views", select: () => ({}) });
  });
}
