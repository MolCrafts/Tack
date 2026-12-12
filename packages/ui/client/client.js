/* DSH supplies React through its browser module table. No second React root. */
window.__ModuleLoader__.load({
  id: "@tack/ui",
  factory: (require) => {
    const { createElement: h } = require("react");
    function TackMark({ size = 28, className }) {
      return h("svg", { width: size, height: size, viewBox: "0 0 32 32", fill: "none", className, "aria-hidden": true },
        h("path", { d: "M6 7h20M16 7v19M10 13h12", stroke: "currentColor", strokeWidth: 3, strokeLinecap: "round", strokeLinejoin: "round" }));
    }
    function TackName() {
      return h("span", { style: { fontSize: 20, fontWeight: 650, letterSpacing: "-0.03em" } }, "Tack");
    }
    function TackHero({ size, className }) {
      return h("div", { className, style: { display: "flex", alignItems: "center", gap: 14 } },
        h(TackMark, { size: Math.min(size, 52) }),
        h("span", { style: { fontSize: 36, fontWeight: 600, letterSpacing: "-0.03em" } }, "Tack"));
    }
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
          try { ctx.sidebarRight.openTab(kind, { params: { sessionId } }); } catch (error) { done.delete(kind); console.warn(`tack-ui: could not open the ${kind} tab`, error); }
        }
      };
      // `mounted` changes before React renders the session's sidebar seat: open after that commit.
      const schedule = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; check(); }, 0); };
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
      return () => { offMounted(); offList(); };
    }
    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.inject(["sidebarRight", "sidebarRightTabs", "sessions"], (c) => c.effect(() => autoOpen(c), "tack-ui: open task tabs"));
        ctx.slots.inject("sidebar.brand.mark", () => ctx.slots.register({ name: "sidebar.brand.mark" }, TackMark));
        ctx.slots.inject("sidebar.brand.name", () => ctx.slots.register({ name: "sidebar.brand.name" }, TackName));
        ctx.slots.inject("conversation.hero.brand.mark", () => ctx.slots.register({ name: "conversation.hero.brand.mark" }, TackHero));
        ctx.effect(() => {
          const original = document.title;
          const update = () => {
            const title = document.title.replace(/DeepSeek Harness|DeepSeek Local|DSH Local Build|Local Build/gi, "Tack");
            if (title !== document.title) document.title = title;
          };
          const observer = new MutationObserver(update);
          observer.observe(document.head, { subtree: true, childList: true, characterData: true });
          update();
          return () => { observer.disconnect(); document.title = original; };
        });
      },
    };
  },
});
