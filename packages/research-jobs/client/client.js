/* Research tab: the molab executions a session started, followed by tack web. DSH supplies React; no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/research-jobs",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useCallback, useEffect, useState } = React;
    const ENDPOINT = "api/tack/research";
    const TAB_ID = "@tack/research-jobs";
    const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

    const CSS = `
.trj { --trj-line:#dcdcd3; --trj-muted:#666a72; --trj-soft:#efefe9; --trj-blue:#1f4fd8; --trj-green:#17795a; --trj-amber:#a3620c; --trj-red:#b3372f;
  --trj-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace; height:100%; overflow:auto; padding:12px 14px; font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .trj { --trj-line:#30333a; --trj-muted:#9a9ea7; --trj-soft:#22252b; --trj-blue:#7f9cff; --trj-green:#4cc29a; --trj-amber:#e0a246; --trj-red:#ef7d74; } }
html.dark .trj, html[data-theme="dark"] .trj { --trj-line:#30333a; --trj-muted:#9a9ea7; --trj-soft:#22252b; --trj-blue:#7f9cff; --trj-green:#4cc29a; --trj-amber:#e0a246; --trj-red:#ef7d74; }
.trj * { box-sizing:border-box; }
.trj h2 { margin:0 0 10px; font-size:13px; font-weight:650; }
.trj-meta { color:var(--trj-muted); font-size:12px; }
.trj-mono { font-family:var(--trj-mono); font-size:11.5px; overflow-wrap:anywhere; }
.trj-card { border:1px solid var(--trj-line); border-radius:9px; padding:9px 11px; margin-bottom:8px; }
.trj-row { display:flex; align-items:center; gap:8px; min-width:0; }
.trj-grow { flex:1; }
.trj-name { font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.trj-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--trj-muted); }
.trj-dot.is-queued, .trj-dot.is-running, .trj-dot.is-finalizing { background:var(--trj-blue); animation:trj-pulse 1.6s ease-in-out infinite; }
.trj-dot.is-succeeded { background:var(--trj-green); }
.trj-dot.is-failed, .trj-dot.is-interrupted { background:var(--trj-red); }
.trj-dot.is-cancelled { background:var(--trj-amber); }
@keyframes trj-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .trj-dot { animation:none !important; } }
.trj-warn { margin-top:6px; padding:5px 8px; border-radius:7px; background:var(--trj-soft); color:var(--trj-amber); font-size:12px; }
.trj-error { color:var(--trj-red); }
`;

    function Execution({ job }) {
      const local = job.backend === "local" || job.target === "local";
      return h("div", { className: "trj-card" },
        h("div", { className: "trj-row" },
          h("span", { className: `trj-dot is-${job.status}`, "aria-hidden": true }),
          h("span", { className: "trj-name", title: job.id }, `${job.experiment} / ${job.run} · ${job.execution}`),
          h("span", { className: "trj-grow" }),
          h("span", { className: "trj-meta" }, job.status)),
        h("div", { className: "trj-meta trj-mono" }, `${job.project} · target ${job.target ?? "?"}${job.backend ? ` (${job.backend})` : ""}`),
        h("div", { className: "trj-meta" }, `started ${job.startedAt.replace("T", " ").slice(0, 19)}${job.finishedAt ? ` · ended ${String(job.finishedAt).replace("T", " ").slice(0, 19)}` : ""}`),
        job.error && h("div", { className: "trj-error trj-mono" }, job.error),
        local && h("div", { className: "trj-warn" }, "Ran on the molab host (target local), not through molq: Tack's compute goes to the registered cluster."));
    }

    function ResearchTab({ sessionId, useProjection }) {
      const tasks = useProjection ? useProjection("tackTasks") : undefined;
      const [jobs, setJobs] = useState(null);
      const [error, setError] = useState("");
      const load = useCallback(async () => {
        if (!sessionId) return;
        try {
          const response = await fetch(`${ENDPOINT}?${new URLSearchParams({ session: sessionId })}`, { credentials: "same-origin", cache: "no-store" });
          const body = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(body.error ?? `research service returned ${response.status}`);
          setJobs(body.executions); setError("");
        } catch (cause) { setError(cause.message); }
      }, [sessionId]);
      useEffect(() => { void load(); }, [load, tasks]);
      const live = (jobs ?? []).some((job) => !TERMINAL.has(job.status));
      useEffect(() => {
        if (!live) return undefined;
        const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 10000);
        return () => clearInterval(timer);
      }, [live, load]);
      return h("div", { className: "trj" },
        h("style", null, CSS),
        h("h2", null, "Research executions"),
        error && h("p", { className: "trj-error", role: "alert" }, error),
        jobs && jobs.length === 0 && h("p", { className: "trj-meta" }, "No molab execution started in this session yet."),
        (jobs ?? []).map((job) => h(Execution, { key: job.id, job })));
    }

    return {
      inject: ["slots", "sidebarRightTabs"],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: TAB_ID, kind: "research", priority: "extension", title: () => "Research" }), "tack-research-jobs: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, ResearchTab));
      },
    };
  },
});
