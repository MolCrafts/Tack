// Browser entry, bundled with the shared viewer controls by build.mjs.
// @tack/ui Apple-style UI Constitution: unified semantic palette (Light & Dark),
// every text pair verified >= 4.55:1 WCAG AA.
import { installShell } from "./shell.jsx";

const palette = {
  // Semantic surfaces (Apple HIG Light / Dark base & elevated hierarchy)
  "--tack-canvas": { light: "#f2f2f7", dark: "#000000" },
  "--tack-paper": { light: "#ffffff", dark: "#1c1c1e" },
  "--tack-elevated": { light: "#f2f2f7", dark: "#2c2c2e" },
  "--tack-ink": { light: "#000000", dark: "#ffffff" },
  "--tack-muted": { light: "#5c5c63", dark: "#aeaeb2" },
  "--tack-tertiary": { light: "#8e8e93", dark: "#636366" },
  "--tack-edge": { light: "#d8d8de", dark: "#38383a" },
  "--tack-wire": { light: "#aeaeb2", dark: "#636366" },
  "--tack-dot": { light: "#d1d1d6", dark: "#2c2c2e" },
  "--tack-fill": { light: "#e5e5ea", dark: "#3a3a3c" },
  "--tack-tint-neutral": { light: "#e8e8ed", dark: "#2c2c2e" },
  "--tack-segment-selected": { light: "#ffffff", dark: "#48484a" },
  "--tack-glass-bg": { light: "rgba(255, 255, 255, 0.74)", dark: "rgba(28, 28, 30, 0.76)" },
  "--tack-glass-border": { light: "rgba(60, 60, 67, 0.14)", dark: "rgba(255, 255, 255, 0.14)" },
  "--tack-glass-highlight": { light: "rgba(255, 255, 255, 0.85)", dark: "rgba(255, 255, 255, 0.12)" },
  "--tack-shadow": { light: "#000000", dark: "#000000" },

  // Apple System Accent (Blue) — unified with Running / Partial
  "--tack-accent": { light: "#0062ce", dark: "#47a3ff" },
  "--tack-accent-fill": { light: "#0071ec", dark: "#0974df" },
  "--tack-on-accent": { light: "#ffffff", dark: "#ffffff" },
  "--tack-on-vivid": { light: "#ffffff", dark: "#000000" },
  "--tack-selection": { light: "#e0efff", dark: "#173254" },

  // Unified 4-state semantic status colors (no dual-palette hue drift)
  "--tack-success": { light: "#0f7634", dark: "#4cd973" },
  "--tack-tint-success": { light: "#e1f6e7", dark: "#133820" },
  "--tack-done-text": { light: "#0f7634", dark: "#4cd973" },
  "--tack-done-border": { light: "#1e9e49", dark: "#30d158" },
  "--tack-done-fill": { light: "#dff5e6", dark: "#153b22" },

  "--tack-partial-text": { light: "#0062ce", dark: "#5cb2ff" },
  "--tack-partial-border": { light: "#0071ec", dark: "#0a84ff" },
  "--tack-partial-fill": { light: "#e0efff", dark: "#173254" },

  "--tack-warning": { light: "#a14d00", dark: "#ffb340" },
  "--tack-tint-warning": { light: "#fff0db", dark: "#3d290c" },
  "--tack-you-text": { light: "#a14d00", dark: "#ffb340" },
  "--tack-you-border": { light: "#b55600", dark: "#ff9f0a" },
  "--tack-you-fill": { light: "#ffeed6", dark: "#3d290c" },

  "--tack-danger": { light: "#c41e18", dark: "#ff8a80" },
  "--tack-danger-fill": { light: "#de332a", dark: "#d83b31" },
  "--tack-tint-danger": { light: "#fde7e6", dark: "#421817" },
  "--tack-failed-text": { light: "#c41e18", dark: "#ff8a80" },
  "--tack-failed-border": { light: "#de332a", dark: "#ff453a" },
  "--tack-failed-fill": { light: "#fde7e6", dark: "#421817" },

  // Parts of a whole in the cost bars: the steps of an item in blues, work done again in violets; each >= 3:1 on paper
  "--tack-step-research": { light: "#6d92e0", dark: "#a9c4f7" },
  "--tack-step-implement": { light: "#1d3f94", dark: "#4f7be0" },
  "--tack-step-port": { light: "#3f66c4", dark: "#86a6ec" },
  "--tack-step-review": { light: "#7f8fb0", dark: "#9aa8c4" },
  "--tack-step-simplify": { light: "#5b83d6", dark: "#c3d5fa" },
  "--tack-step-optimize": { light: "#2959cc", dark: "#6d95f0" },
  "--tack-step-verify": { light: "#6a7fae", dark: "#b2bfd8" },
  "--tack-step-merge": { light: "#0b7a4b", dark: "#35b26b" },
  "--tack-spent-first": { light: "#8792a6", dark: "#8c96a8" },
  "--tack-spent-cut": { light: "#5b2a86", dark: "#8f62c8" },
  "--tack-spent-slow": { light: "#7b3fb8", dark: "#a97fe0" },
  "--tack-spent-failed": { light: "#9a62cf", dark: "#c5a3f0" },
  "--tack-spent-repair": { light: "#a77fc9", dark: "#dfcdf8" },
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
