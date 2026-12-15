// Browser entry, bundled with the shared viewer controls by build.mjs.
import { installShell } from "./shell.jsx";
const palette = {
  "--tack-paper": { light: "#ffffff", dark: "#1c2432" },
  "--tack-canvas": { light: "#f5f8fc", dark: "#151d29" },
  "--tack-ink": { light: "#172137", dark: "#edf2fc" },
  "--tack-muted": { light: "#52627c", dark: "#acb9ce" },
  "--tack-edge": { light: "#dbe2ed", dark: "#39475d" },
  "--tack-accent": { light: "#2959cc", dark: "#a1b9ff" },
  "--tack-on-accent": { light: "#ffffff", dark: "#101828" },
  "--tack-selection": { light: "#e8efff", dark: "#243653" },
  "--tack-success": { light: "#087956", dark: "#73d9b0" },
  "--tack-warning": { light: "#8a530b", dark: "#f0bf74" },
  "--tack-danger": { light: "#b22640", dark: "#ff9baa" },
  "--tack-wire": { light: "#a5b8d0", dark: "#576c89" },
  "--tack-dot": { light: "#d1dbe9", dark: "#35445b" },
  "--tack-tint-violet": { light: "#eeeafc", dark: "#332b5c" },
  "--tack-tint-danger": { light: "#fbe8eb", dark: "#4a2430" },
  "--tack-tint-warning": { light: "#fbf0df", dark: "#44351c" },
  "--tack-tint-success": { light: "#e3f3ec", dark: "#173d33" },
  "--tack-tint-neutral": { light: "#eef2f7", dark: "#243042" },
  "--tack-violet": { light: "#6b4fd8", dark: "#b7a6ff" },
};
for (const [token, source] of Object.entries({
  "--dsw-alias-bg-base": "paper",
  "--dsw-specific-sidebar-fill": "canvas",
  "--dsw-specific-input-major": "paper",
  "--dsw-alias-label-primary": "ink",
  "--dsw-alias-label-secondary": "muted",
  "--dsw-alias-interactive-bg-hover": "selection",
  "--dsw-alias-state-business-primary": "accent",
}))
  palette[token] = palette["--tack-" + source];

/**
 * Open a session's Tack task tabs when it comes on screen (docs/specs/normalization.md):
 * the host's `tackTasks` projection lists the kinds of Tack plugin tasks the session
 * owns, pushed with the session list; each kind is a right-sidebar tab type its plugin
 * registers. A kind that appears while the session is on screen opens too.
 */
function autoOpen(ctx) {
  const shown = new Map();
  let pending = false;
  const kindsOf = (sessionId) => {
    const value = ctx.sessions.list.getSnapshot().projectionsBySession?.[sessionId]?.values?.tackTasks;
    return Array.isArray(value?.kinds) ? value.kinds : [];
  };
  const check = () => {
    const sessionId = ctx.sidebarRight.mounted.getSnapshot();
    if (sessionId === undefined) return;
    const done = shown.get(sessionId) ?? new Set();
    shown.set(sessionId, done);
    for (const kind of kindsOf(sessionId)) {
      if (done.has(kind) || ctx.sidebarRightTabs.get?.(kind) === undefined) continue;
      done.add(kind);
      try {
        ctx.sidebarRight.openTab(kind, { params: { sessionId } });
      } catch (error) {
        done.delete(kind);
        console.warn(`tack-ui: could not open the ${kind} tab`, error);
      }
    }
  };
  // `mounted` changes before React renders the session's sidebar seat: open after that commit.
  const schedule = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      check();
    }, 0);
  };
  let last;
  const onMounted = () => {
    const sessionId = ctx.sidebarRight.mounted.getSnapshot();
    // Every visit to a session opens its tabs again (a closed tab reopens on the next visit).
    if (sessionId !== last && last !== undefined) shown.delete(last);
    last = sessionId;
    schedule();
  };
  const offMounted = ctx.sidebarRight.mounted.subscribe(onMounted);
  const offList = ctx.sessions.list.subscribe(schedule);
  schedule();
  return () => {
    offMounted();
    offList();
  };
}
export default {
  inject: ["slots"],
  apply(ctx) {
    ctx.inject(["theme"], (c) => c.effect(() => c.theme.overrideTokens("tack", palette), "tack-ui: palette"));
    ctx.inject(["sidebarRight", "sidebarRightTabs", "sessions"], (c) =>
      c.effect(() => autoOpen(c), "tack-ui: open task tabs"),
    );
    installShell(ctx);
  },
};
