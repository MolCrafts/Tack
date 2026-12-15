/* Superagent pane: what Tack does on GitHub, as each repository's WORKFLOW.md asks (Figma: Tack / Design / "Superagent pane — watching Corporis"). DSH supplies React through its browser module table: no second React root, no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/superagent",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState } = React;
    /* Plugin viewer */
    /* Plugin chat */
    const ENDPOINT = "api/superagent";
    const PANEL_SLOT = "tack.superagent.panel";
    const CHAT_SLOT = "tack.superagent.chat";
    const POLL_MS = 3000;

    const CSS = `
.tsa { --tsa-bg:var(--tack-paper,#fff); --tsa-surface:var(--tack-paper,#fff); --tsa-soft:var(--tack-canvas,#f5f8fc); --tsa-line:var(--tack-edge,#dbe2ed); --tsa-ink:var(--tack-ink,#172137); --tsa-muted:var(--tack-muted,#52627c); --tsa-faint:var(--tack-muted,#52627c); --tsa-text2:var(--tack-muted,#52627c);
  --tsa-blue:var(--tack-accent,#2959cc); --tsa-green:var(--tack-success,#087956); --tsa-amber:var(--tack-warning,#8a530b); --tsa-red:var(--tack-danger,#b22640); --tsa-violet:#6b4fbb; --tsa-track:var(--tack-edge,#dbe2ed); --tsa-dots:var(--tack-dot,#d1dbe9);
  --tsa-mono:"JetBrains Mono","SF Mono",ui-monospace,Menlo,monospace;
  display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; width:100%; height:100%; overflow:hidden; container-type:inline-size;
  padding-top:var(--dsh-frame-top-clearance,0px); background:var(--tsa-bg); color:var(--tsa-ink); font:13px/1.5 var(--dsw-font-family,system-ui,sans-serif); }
.tsa-seat { height:100%; min-height:0; min-width:0; display:flex; flex-direction:column; background:var(--tack-canvas,#f5f8fc); }
.tsa-seat > .tsa { height:auto; }
.tsa * { box-sizing:border-box; }
.tsa h1,.tsa h2,.tsa h3,.tsa p { margin:0; }
.tsa button,.tsa textarea,.tsa select,.tsa input { font:inherit; color:inherit; }
.tsa button { cursor:pointer; }
.tsa button:disabled { opacity:.45; cursor:default; }
.tsa a { color:var(--tsa-blue); text-decoration:none; }
.tsa a:hover { text-decoration:underline; }
.tsa :focus-visible { outline:2px solid var(--tsa-blue); outline-offset:2px; }
.tsa-row { display:flex; align-items:center; gap:8px; min-width:0; }
.tsa-grow { flex:1; min-width:0; }
.tsa-mono { font-family:var(--tsa-mono); font-size:12px; }
.tsa-muted { color:var(--tsa-muted); font-size:12px; }
.tsa-soft { color:var(--tsa-text2); }
.tsa-sr { position:absolute; width:1px; height:1px; overflow:hidden; clip:rect(0 0 0 0); }
.tsa .is-done { --tone:var(--tsa-green); } .tsa .is-run { --tone:var(--tsa-blue); } .tsa .is-wait { --tone:var(--tsa-muted); } .tsa .is-bad { --tone:var(--tsa-red); } .tsa .is-hold { --tone:var(--tsa-amber); }
.tsa-head { display:grid; gap:12px; padding:12px 14px 14px 20px; border-bottom:1px solid var(--tsa-line); background:var(--tsa-surface); }
.tsa-pick { position:relative; display:inline-flex; align-items:center; border:1px solid var(--tsa-line); border-radius:8px; min-width:0; color:var(--tsa-text2); }
.tsa-pick select { appearance:none; border:0; background:transparent; padding:5px 26px 5px 10px; font-weight:600; color:var(--tsa-ink); max-width:220px; text-overflow:ellipsis; cursor:pointer; }
.tsa-pick svg { position:absolute; right:8px; pointer-events:none; }
.tsa-icon { display:inline-grid; place-items:center; width:30px; height:30px; border:0; border-radius:7px; background:transparent; color:var(--tsa-text2); }
.tsa-icon:hover, .tsa-icon[aria-pressed="true"] { background:var(--tsa-soft); color:var(--tsa-ink); }
.tsa-pill { display:inline-flex; align-items:center; gap:5px; padding:2px 9px 2px 7px; border-radius:999px; font-size:12px; font-weight:500; white-space:nowrap; color:var(--tone); background:color-mix(in srgb, var(--tone) 9%, transparent); }
.tsa-pill i { width:6px; height:6px; border-radius:50%; background:currentColor; }
.tsa-pill.is-run i { animation:tsa-pulse 1.6s ease-in-out infinite; }
@keyframes tsa-pulse { 50% { opacity:.35; } }
.tsa-watch { display:inline-flex; align-items:center; gap:6px; padding:3px 9px 3px 7px; border:1px solid var(--tsa-line); border-radius:7px; font-size:12px; font-weight:500; white-space:nowrap; }
.tsa-watch.is-off { color:var(--tsa-muted); border-style:dashed; font-weight:400; }
.tsa-watch svg { color:var(--tsa-green); }
.tsa-watch small { color:var(--tsa-muted); font-weight:400; font-size:12px; }
.tsa-tally { display:inline-flex; align-items:center; gap:6px; color:var(--tsa-text2); white-space:nowrap; }
.tsa-tally i { width:7px; height:7px; border-radius:50%; background:var(--tone); }
.tsa-tally b { color:var(--tsa-ink); font-weight:600; }
.tsa-banner { margin:0; padding:8px 20px; font-size:12px; border-bottom:1px solid var(--tsa-line); background:var(--tsa-soft); color:var(--tsa-text2); }
.tsa-banner.is-bad { color:var(--tsa-red); }
.tsa-body { flex:1; min-height:0; position:relative; }
.tsa-head > .tsa-row { flex-wrap:wrap; }
.tsa-icon { flex:none; }
.tsa-inbox { position:absolute; inset:0; overflow:auto; padding:20px; display:flex; flex-direction:column; gap:20px; }
.tsa-inbox > * { width:min(340px,100%); }
.tsa-body[data-card] .tsa-inbox { padding-right:min(456px,48%); }
.tsa-body .tack-detail { width:min(440px,44%); }
.tsa-body .tack-detail[data-full] { width:auto; }
.tsa-group { display:grid; gap:9px; }
.tsa-group > .tsa-card { position:relative; }
.tsa-group > .tsa-card + .tsa-card::before { content:""; position:absolute; bottom:100%; left:18px; width:1px; height:10px; background:var(--tack-wire,#a5b8d0); }
.tsa-label { display:flex; gap:6px; font-size:10.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--tsa-muted); padding-left:2px; }
.tsa-label span { color:var(--tsa-faint); }
.tsa-card { display:grid; gap:6px; width:100%; text-align:left; padding:9px 11px; border:1px solid var(--tsa-line); border-radius:9px; background:var(--tsa-surface); box-shadow:0 1px 3px #0f172a12; }
.tsa-card:hover { border-color:var(--tsa-faint); }
.tsa-card[aria-pressed="true"] { border-color:var(--tsa-blue); box-shadow:0 0 0 1px var(--tsa-blue), 0 4px 12px #0f172a1f; }
.tsa-card b { font-weight:500; font-size:12.5px; line-height:17px; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
.tsa-kind { flex:none; padding:0 5px; border-radius:4px; font-size:10.5px; font-weight:600; line-height:16px; color:var(--kind); background:color-mix(in srgb, var(--kind) 10%, transparent); }
.tsa-kind.is-ci { --kind:var(--tsa-red); } .tsa-kind.is-review { --kind:var(--tsa-violet); } .tsa-kind.is-reply { --kind:var(--tsa-blue); } .tsa-kind.is-request { --kind:var(--tsa-text2); }
.tsa-state { display:flex; align-items:center; gap:6px; font-size:11.5px; color:var(--tone); }
.tsa-state.is-wait { color:var(--tsa-text2); }
.tsa-glyph { display:inline-grid; place-items:center; flex:none; color:var(--tone); }
.tsa-bar { display:block; height:3px; border-radius:3px; background:var(--tsa-track); overflow:hidden; }
.tsa-bar i { display:block; height:100%; background:var(--tone); border-radius:inherit; transition:width .4s cubic-bezier(.2,.7,.3,1); }
.tsa-empty { color:var(--tsa-muted); padding:18px 4px; line-height:1.6; }
.tsa-task { min-width:0; display:flex; flex-direction:column; }
.tsa-heading { display:grid; gap:6px; padding:16px 20px 12px; }
.tsa-heading > .tsa-row { flex-wrap:wrap; row-gap:4px; }
.tsa-heading h2 { font-size:16px; font-weight:600; line-height:21px; letter-spacing:-.01em; }
.tsa-heading p { color:var(--tsa-text2); font-size:12px; }
.tsa-canvas { position:relative; flex:none; background:var(--tsa-soft); border-block:1px solid var(--tsa-line); }
.tsa-canvas iframe { width:100%; height:270px; border:0; display:block; }
.tsa-steps { list-style:none; margin:0; padding:10px 20px; display:grid; }
.tsa-steps li { padding:6px 0; border-bottom:1px solid var(--tsa-line); }
.tsa-workflow { padding:4px 20px 10px; }
.tsa-workflow summary { cursor:pointer; color:var(--tsa-blue); }
.tsa-detail { padding:16px 20px; display:flex; flex-direction:column; gap:16px; }
.tsa-section { display:grid; gap:8px; }
.tsa-section h3 { display:flex; gap:6px; font-size:10.5px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--tsa-muted); }
.tsa-section h3 span { color:var(--tsa-faint); }
.tsa-text { white-space:pre-wrap; overflow-wrap:anywhere; color:var(--tsa-text2); font-size:12.5px; }
.tsa-line { display:flex; align-items:baseline; gap:8px; min-width:0; font-size:12.5px; }
.tsa-line > .tsa-glyph { align-self:center; }
.tsa-line small { color:var(--tsa-muted); font-size:11.5px; white-space:nowrap; }
.tsa-line .tsa-grow { overflow:hidden; text-overflow:ellipsis; }
.tsa-log { max-height:240px; overflow:auto; background:var(--tsa-soft); border-radius:8px; padding:6px 10px; font-family:var(--tsa-mono); font-size:11.5px; }
.tsa-log > div { display:grid; grid-template-columns:58px 1fr; gap:8px; padding:2px 0; }
.tsa-log span:first-child { color:var(--tsa-muted); }
.tsa-log span:last-child { white-space:pre-wrap; overflow-wrap:anywhere; }
.tsa-btn { border:1px solid var(--tsa-line); background:var(--tsa-surface); border-radius:7px; padding:3px 10px; font-size:12px; }
.tsa-btn:hover:not(:disabled) { border-color:var(--tsa-faint); }
.tsa-btn.is-primary { background:var(--tsa-blue); border-color:var(--tsa-blue); color:var(--tack-on-accent,#fff); }
.tsa-btn.is-danger { color:var(--tsa-red); }
.tsa-form { display:grid; gap:8px; padding:12px; border:1px solid var(--tsa-line); border-radius:10px; background:var(--tsa-surface); }
.tsa-form label { display:grid; gap:4px; font-size:12px; color:var(--tsa-muted); }
.tsa-form textarea, .tsa-form select, .tsa-form input { width:100%; border:1px solid var(--tsa-line); border-radius:7px; background:var(--tsa-bg); padding:5px 8px; }
.tsa-form textarea { min-height:80px; resize:vertical; }
.tsa-form-row { display:grid; grid-template-columns:1fr 90px; gap:8px; }
.tsa-error { color:var(--tsa-red); font-size:12px; }
.tsa-off { max-width:560px; margin:40px auto; padding:0 20px; display:grid; gap:12px; }
.tsa-pre { margin:0; overflow:auto; background:var(--tsa-soft); border-radius:8px; padding:8px 10px; font-family:var(--tsa-mono); font-size:11.5px; white-space:pre-wrap; }
@media (prefers-reduced-motion: reduce) { .tsa-pill.is-run i { animation:none; } .tsa-bar i { transition:none; } }
@container (max-width: 680px) { .tsa-body[data-card] .tsa-inbox { padding:12px; } .tsa-body .tack-detail { width:auto; inset:auto 8px 8px; max-height:72%; } .tsa-body .tack-detail[data-full] { inset:8px; max-height:none; } .tsa-head { padding-inline:12px; } .tsa-pick select { max-width:42cqw; } }
`;

    async function call(init) {
      const response = await fetch(ENDPOINT, { credentials: "same-origin", cache: "no-store", ...(init ?? {}) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(result.error ?? `Superagent returned ${response.status}`), { status: response.status });
      return result;
    }
    const post = (body) => call({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    function useSnapshot() {
      const [state, setState] = useState({ value: null, error: null });
      const [tick, setTick] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        let busy = false;
        const run = async () => {
          if (busy) return;
          busy = true;
          try {
            const value = await call({ signal: controller.signal });
            if (!controller.signal.aborted) setState({ value, error: null });
          } catch (cause) {
            if (!controller.signal.aborted) setState((prev) => ({ value: cause.status === 404 ? null : prev.value, error: cause }));
          } finally { busy = false; }
        };
        void run();
        const timer = setInterval(() => { if (document.visibilityState === "visible") void run(); }, POLL_MS);
        return () => { controller.abort(); clearInterval(timer); };
      }, [tick]);
      return [state, () => setTick((n) => n + 1)];
    }

    // ── formatting ───────────────────────────────────────────────────────────
    const ESC = String.fromCharCode(27);
    const stripAnsi = (text) => String(text ?? "").split(ESC).map((part, i) => (i === 0 ? part : part.replace(/^\[[0-9;]*[A-Za-z]/, ""))).join("");
    const span = (ms) => {
      const s = Math.max(0, Math.round(ms / 1000));
      return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : s < 86400 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
    };
    const ago = (at, now) => (at ? `${span(now - at).split(" ")[0]} ago` : "");
    const clock = (at) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    const short = (sha) => String(sha ?? "").slice(0, 7);
    const ACTIVE = ["queued", "running", "waiting"];
    const isActive = (task) => ACTIVE.includes(task.stage);
    const DAY = 86_400_000;

    // ── what a task is and where it stands ──────────────────────────────────
    /** What the task was started for (tasks stored before origins existed are requests). */
    const originOf = (task) => task.origin ?? "request";
    const KIND = { ci: "CI fix", review: "Review", reply: "Reply", request: "Request" };
    /** How the inbox names a task: a red branch by its commit, everything else by its number. */
    const refOf = (task) => (originOf(task) === "ci" && task.brokenSha ? `${task.base} · ${short(task.brokenSha)}` : `#${task.number}`);

    /** A tone for colour and a sentence for the stage. */
    function stageOf(task, now) {
      const origin = originOf(task);
      switch (task.stage) {
        case "running": return { tone: "run", label: task.live ? `Working · ${task.live.driver} · attempt ${task.live.attempt}` : "Working" };
        case "queued":
          if (task.nextRunAt && task.nextRunAt > now) return { tone: "hold", label: `Retrying in ${span(task.nextRunAt - now)}` };
          return { tone: "wait", label: "Queued" };
        case "waiting":
          if (task.waitingOn === "ci") return { tone: "hold", label: task.prNumber !== undefined ? `PR #${task.prNumber} · waiting for CI` : "Waiting for CI" };
          if (task.waitingOn === "review") return { tone: "done", label: task.prNumber !== undefined ? `PR #${task.prNumber} · ready for review` : "Ready for review" };
          return { tone: "hold", label: "Waiting for a person" };
        case "done": return { tone: "done", label: origin === "review" ? "Review posted" : origin === "reply" ? "Answered" : "Done" };
        case "blocked": return { tone: "bad", label: "Blocked" };
        case "failed": return { tone: "bad", label: "Failed" };
        case "cancelled": return { tone: "wait", label: "Cancelled" };
        default: return { tone: "wait", label: task.stage };
      }
    }

    /**
     * The task's steps as Molab node readouts: what started it, the worker's
     * part, and what followed on GitHub (a review or reply is posted; a fix
     * goes through a pull request, its checks and the merge).
     */
    function steps(task, now) {
      const origin = originOf(task);
      const last = task.history[task.history.length - 1];
      const first = task.notes[0];
      const answered = task.history.some((a) => a.outcome === "ready" || a.outcome === "waiting");
      const trigger = {
        title: { ci: "CI failed", review: "New commits", reply: "New issue", request: "Request" }[origin],
        status: "completed",
        elapsed: origin === "ci" ? `${task.base ?? ""} · ${short(task.brokenSha)}` : first ? `${first.actor ? `@${first.actor}` : "Tack"} · ${ago(first.at, now)}` : "",
      };
      const work = {
        title: { ci: "Fix", review: "Review", reply: "Reply", request: "Work" }[origin],
        status: task.stage === "running" ? "running" : answered ? "completed" : task.stage === "blocked" || task.stage === "failed" ? "failed" : "pending",
        elapsed: task.stage === "running" && task.live ? `attempt ${task.live.attempt} · ${span(now - task.live.startedAt)}`
          : task.stage === "queued" && task.nextRunAt > now ? `retry in ${span(task.nextRunAt - now)}`
          : last ? `${task.history.length} attempt${task.history.length > 1 ? "s" : ""} · ${last.turns} turn${last.turns === 1 ? "" : "s"}` : "queued",
      };
      if (origin === "review" || origin === "reply") {
        const posted = task.stage === "done" && answered;
        return [trigger, work, { title: origin === "review" ? "Review posted" : "Reply posted", status: posted ? "completed" : "pending", elapsed: posted ? (origin === "review" ? `on ${short(task.reviewedSha)}` : ago(task.updatedAt, now)) : "" }];
      }
      const pr = task.isPr ? task.number : task.prNumber;
      const fixing = task.pending.some((id) => id.startsWith("checks:")) || (task.stage === "running" && task.notes.some((n) => n.kind === "checks_failed" && n.at >= (last?.startedAt ?? 0) - 600_000));
      const checks = task.pushedSha === undefined ? { status: "pending", elapsed: "" }
        : fixing ? { status: "failed", elapsed: `failed on ${short(task.ciSha)} · fixing` }
        : task.stage === "waiting" && task.waitingOn === "ci" ? { status: "running", elapsed: `running on ${short(task.pushedSha)}` }
        : task.ciSha === task.pushedSha ? { status: "completed", elapsed: `passed on ${short(task.pushedSha)}` }
        : { status: "skipped", elapsed: "no result reported" };
      const merge = task.stage === "done" ? { status: "completed", elapsed: task.summary ?? "merged" }
        : task.stage === "cancelled" ? { status: "skipped", elapsed: task.summary ?? "cancelled" }
        : task.stage === "waiting" && task.waitingOn === "review" ? { status: "running", elapsed: "waiting for a maintainer" }
        : { status: "pending", elapsed: "" };
      return [trigger, work,
        { title: "Pull request", status: pr !== undefined ? "completed" : "pending", elapsed: pr !== undefined ? `#${pr}` : "" },
        { title: "Checks", ...checks },
        { title: "Merge", ...merge }];
    }
    /** Steps through so far, for a card's bar. */
    const through = (list) => list.filter((s) => s.status === "completed").length / list.length;
    const TONE_OF = { completed: "done", running: "run", failed: "bad", pending: "wait", skipped: "wait" };

    function webOrigin(task) {
      try { return new URL(task.url).origin; } catch { return "https://github.com"; }
    }
    const prUrl = (task) => `${webOrigin(task)}/${task.repo}/pull/${task.isPr ? task.number : task.prNumber}`;
    const commitUrl = (task, sha) => `${webOrigin(task)}/${task.repo}/commit/${sha}`;
    const link = (href, text) => h("a", { href, target: "_blank", rel: "noreferrer" }, text);

    const NOTE = { mention: "mention", labeled: "label", review: "review", checks_failed: "CI failed", enqueue: "from Tack", opened: "new issue", pushed: "new commits", branch_failed: "branch red" };
    const OUTCOME = { ready: "done", waiting: "asked a person", blocked: "blocked", failed: "failed", interrupted: "interrupted", stalled: "stalled" };

    // ── small pieces ─────────────────────────────────────────────────────────
    const GLYPH = { done: "M5 12l5 5 9-10", run: "M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5", wait: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18", bad: "M6 6l12 12M18 6L6 18", hold: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7v5l3 2" };
    const svg = (d, size = 16, width = 1.7) => h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: width, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true }, h("path", { d }));
    const Glyph = ({ tone, size = 13 }) => h("span", { className: `tsa-glyph is-${tone}` }, svg(GLYPH[tone] ?? GLYPH.wait, size, 2.3));
    const Pill = ({ tone, label }) => h("span", { className: `tsa-pill is-${tone}` }, h("i"), label);
    const Kind = ({ task }) => h("span", { className: `tsa-kind is-${originOf(task)}` }, KIND[originOf(task)]);
    const Bar = ({ value, tone }) => h("span", { className: `tsa-bar is-${tone}`, role: "progressbar", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(100 * value) }, h("i", { style: { width: `${Math.round(100 * value)}%` } }));
    const ICON = { close: "M6 6l12 12M6 18 18 6", expand: "M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7", restore: "M4 14h6v6M20 10h-6V4M14 10l6-6M10 14l-6 6", aside: "M3 4h18v16H3zM14 4v16", back: "M19 12H5m7-7-7 7 7 7", pause: "M9 6v12M15 6v12", resume: "M8 5l11 7-11 7z", add: "M12 6v12M6 12h12", down: "M6 9l6 6 6-6" };
    const IconButton = ({ d, label, onClick, pressed }) => h("button", { type: "button", className: "tsa-icon", title: label, "aria-label": label, "aria-pressed": pressed, onClick }, svg(d, 17), h("span", { className: "tsa-sr" }, label));

    function TaskCard({ task, active, now, onSelect }) {
      const stage = stageOf(task, now);
      const list = steps(task, now);
      return h("button", { type: "button", className: "tsa-card", onClick: () => onSelect(task.key), "aria-pressed": active },
        h("span", { className: "tsa-row" }, h(Kind, { task }), h("span", { className: "tsa-mono tsa-soft" }, refOf(task)), h("span", { className: "tsa-grow" }), h("span", { className: "tsa-muted" }, ago(task.updatedAt, now))),
        h("b", null, task.title || task.key),
        h("span", { className: `tsa-state is-${stage.tone}` }, h(Glyph, { tone: stage.tone, size: 12 }), stage.label),
        isActive(task) && h(Bar, { value: through(list), tone: stage.tone === "done" ? "done" : "run" }));
    }

    /** The task's steps on Molab's FlowGram canvas (or as a list without the viewer), top to bottom. */
    function Steps({ task, now }) {
      const [showGraph, setShowGraph] = useState(false);
      const list = steps(task, now);
      const graph = React.useMemo(() => ({ task_configs: list.map((s) => ({ id: s.title, type: "phase", label: s.title })), links: list.slice(1).map((s, i) => ({ from: list[i].title, to: s.title, kind: "control" })) }), [list.map((s) => s.title).join("\n")]);
      const current = (list.find((s) => s.status === "running" || s.status === "failed") ?? [...list].reverse().find((s) => s.status === "completed") ?? list[0]).title;
      const readouts = Object.fromEntries(list.map((s) => [s.title, { title: s.title, status: s.status, selected: s.title === current, execution: { elapsed: s.elapsed } }]));
      return h(React.Fragment, null,
        h("ol", { className: "tsa-steps", "aria-label": `Steps of ${task.key}` }, list.map((s) => h("li", { key: s.title },
          h("span", { className: "tsa-row" }, h(Glyph, { tone: TONE_OF[s.status] }), h("b", null, s.title),
            h("span", { className: "tsa-grow" }), h("small", { className: "tsa-muted" }, [s.status, s.elapsed].filter(Boolean).join(" · ")))))),
        typeof viewerSource === "string" && h("details", { className: "tsa-workflow", onToggle: (event) => setShowGraph(event.currentTarget.open) },
          h("summary", null, "Workflow graph"),
          showGraph && h("div", { className: "tsa-canvas" }, h(Viewer, { title: `Workflow of ${task.key}`, graph, readouts, focus: current, open: () => {} }))));
    }

    function TaskDetail({ task, now, act }) {
      const stage = stageOf(task, now);
      const [error, setError] = useState("");
      const run = async (action) => {
        setError("");
        try { await act({ action, task: task.key }); } catch (cause) { setError(cause.message); }
      };
      const pr = task.isPr ? task.number : task.prNumber;
      const history = [...task.history].reverse();
      const notes = [...task.notes].reverse();
      return h("article", { className: "tsa-task", "aria-label": `Task ${task.key}` },
        h("div", { className: "tsa-heading" },
          h("div", { className: "tsa-row" }, h(Kind, { task }), h("span", { className: "tsa-mono tsa-soft" }, task.repo), h("span", { className: "tsa-grow" }), h(Pill, { tone: stage.tone, label: stage.label })),
          h("h2", null, task.url ? link(task.url, task.title || task.key) : task.title || task.key),
          h("p", null, [refOf(task), task.branch && `on ${task.branch}`, pr !== undefined && !task.isPr ? "→ " : null].filter(Boolean).join(" "),
            pr !== undefined && !task.isPr ? link(prUrl(task), `PR #${pr}`) : null,
            task.pushedSha ? h(React.Fragment, null, " · pushed ", link(commitUrl(task, task.pushedSha), short(task.pushedSha))) : null)),
        h(Steps, { task, now }),
        h("div", { className: "tsa-detail" },
          h("div", { className: "tsa-row" },
            task.stage !== "running" && task.stage !== "done" && h("button", { type: "button", className: "tsa-btn", onClick: () => run("retry") }, "Run again"),
            isActive(task) && h("button", { type: "button", className: "tsa-btn is-danger", onClick: () => run("cancel") }, "Cancel"),
            h("span", { className: "tsa-grow" }),
            h("span", { className: "tsa-muted" }, `${task.driver === "codex" ? "Codex" : "Claude Code"} · ${task.attempts} attempt${task.attempts === 1 ? "" : "s"}`,
              task.failures > 0 ? ` · ${task.failures} failed in a row` : "", task.transientFailures ? ` · ${task.transientFailures} GitHub/network retries` : "")),
          error && h("p", { className: "tsa-error", role: "alert" }, error),
          task.summary && h("section", { className: "tsa-section" }, h("h3", null, "Latest summary"), h("p", { className: "tsa-text" }, task.summary)),
          task.lastError && h("section", { className: "tsa-section" }, h("h3", null, "Last error"), h("pre", { className: "tsa-pre tsa-error" }, task.lastError)),
          task.live && h("section", { className: "tsa-section" },
            h("h3", null, `Live · ${task.live.driver} · ${span(now - task.live.startedAt)}`),
            task.live.events.length === 0 ? h("p", { className: "tsa-muted" }, "Starting the worker…") :
              h("div", { className: "tsa-log", role: "log" }, task.live.events.slice().reverse().map((e, i) => h("div", { key: `${e.at}-${i}` },
                h("span", null, clock(e.at)), h("span", null, `${e.type === "message" ? "" : `${e.type} `}${stripAnsi(e.text ?? "").trim().slice(0, 600)}`))))),
          h("section", { className: "tsa-section" }, h("h3", null, "Asked", h("span", null, task.notes.length)),
            notes.length === 0 ? h("p", { className: "tsa-muted" }, "Nothing yet.") :
              notes.map((n) => h("div", { key: n.triggerId, className: "tsa-line" },
                h(Glyph, { tone: task.pending.includes(n.triggerId) ? "hold" : "done" }),
                h("span", { className: "tsa-grow" }, n.body ? stripAnsi(n.body).slice(0, 220) : NOTE[n.kind] ?? n.kind),
                h("small", null, `${NOTE[n.kind] ?? n.kind}${n.actor ? ` · @${n.actor}` : ""} · ${ago(n.at, now)}`)))),
          h("section", { className: "tsa-section" }, h("h3", null, "Attempts", h("span", null, task.history.length)),
            history.length === 0 ? h("p", { className: "tsa-muted" }, "No attempt yet.") :
              history.map((a) => h("div", { key: `${a.n}-${a.startedAt}`, className: "tsa-line" },
                h(Glyph, { tone: a.endedAt === undefined ? "run" : a.outcome === "ready" || a.outcome === "waiting" ? "done" : "bad" }),
                h("span", { className: "tsa-grow" }, (a.error ?? a.summary ?? (a.endedAt === undefined ? "working" : "")).slice(0, 220)),
                h("small", null, `#${a.n} · ${a.endedAt === undefined ? "running" : OUTCOME[a.outcome] ?? a.outcome ?? "—"} · ${span((a.endedAt ?? now) - a.startedAt)}`))))));
    }

    function NewTask({ repos, config, onDone }) {
      const [repo, setRepo] = useState(repos[0] ?? "");
      const [number, setNumber] = useState("");
      const [instruction, setInstruction] = useState("");
      const [driver, setDriver] = useState(config.defaultDriver);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState("");
      const submit = async (event) => {
        event.preventDefault();
        const n = Number(number);
        if (!Number.isInteger(n) || n <= 0) { setError("Give the issue or pull request number."); return; }
        if (instruction.trim() === "") { setError("Say what to do."); return; }
        setBusy(true); setError("");
        try {
          await post({ action: "enqueue", repo, number: n, instruction, driver });
          onDone(`${repo}#${n}`);
        } catch (cause) { setError(cause.message); } finally { setBusy(false); }
      };
      return h("form", { className: "tsa-form", onSubmit: submit, "aria-label": "Ask on an issue" },
        h("div", { className: "tsa-form-row" },
          h("label", null, "Repository", h("select", { value: repo, onChange: (e) => setRepo(e.target.value) }, repos.map((r) => h("option", { key: r, value: r }, r)))),
          h("label", null, "Issue / PR #", h("input", { value: number, inputMode: "numeric", onChange: (e) => setNumber(e.target.value.replace(/[^0-9]/g, "")) }))),
        h("label", null, "What to do", h("textarea", { value: instruction, placeholder: "Fix the failing test in …", onChange: (e) => setInstruction(e.target.value) })),
        h("label", null, "Worker", h("select", { value: driver, onChange: (e) => setDriver(e.target.value) }, ["codex", "claude"].map((d) => h("option", { key: d, value: d }, d === "codex" ? "Codex" : "Claude Code")))),
        error && h("p", { className: "tsa-error", role: "alert" }, error),
        h("div", { className: "tsa-row" },
          h("button", { className: "tsa-btn is-primary", type: "submit", disabled: busy }, busy ? "Queuing…" : "Queue task"),
          h("span", { className: "tsa-muted" }, `Same as commenting ${config.trigger} on it.`)));
    }

    function Off({ error, back }) {
      return h("div", { className: "tsa-off" },
        h("div", { className: "tsa-row" }, back && h(IconButton, { d: ICON.back, label: "Back to conversation", onClick: back }), h("h1", { style: { fontSize: 15 } }, "Superagent")),
        error?.status === 404
          ? h(React.Fragment, null,
            h("p", null, "The Superagent is installed but switched off in this Tack. Installed as a GitHub App, it serves every repository the App is installed on, and does there what each repository's WORKFLOW.md asks (watch:), plus whatever someone with write access asks by mentioning it."),
            h("p", null, "Switch it on with a deployment patch and restart:"),
            h("pre", { className: "tsa-pre" }, "# superagent.patch.yml\n- id: tack-superagent\n  disabled: false\n  config:\n    auth: app\n    botLogin: your-app[bot]\n    trigger: \"@your-app\"\n    github:\n      appId: 123456\n      privateKeyFile: ~/.config/tack/superagent/app.pem\n    webhookPath: \"\"        # poll only\n\ntack web --patch superagent.patch.yml"))
          : h("p", { className: error ? "tsa-error" : "tsa-muted", role: error ? "alert" : "status" }, error ? error.message : "Loading…"));
    }

    /** One watched kind of work: which repositories ask for it, and how many such tasks are open. */
    function Watch({ label, repos, open }) {
      const on = repos.length > 0;
      return h("span", { className: `tsa-watch${on ? "" : " is-off"}`, title: on ? `Asked for by ${repos.join(", ")} (WORKFLOW.md)` : "No repository's WORKFLOW.md asks for this" },
        on && svg(GLYPH.done, 13, 2.2), label, h("small", null, on ? String(open) : "off"));
    }

    /** The whole pane, pure in its inputs (tests render it from plain data). */
    function SuperagentView({ data, error, now, selected, onSelect, act, back, adding, setAdding, repo, setRepo, covered, toggleScreen }) {
      const [closed, setClosed] = useState(false);
      const [wide, setWide] = useState(false);
      if (!data) return h("div", { className: "tsa" }, h("style", null, CSS), h(Off, { error, back }));
      const repos = data.config.repos;
      const shown = data.tasks.filter((t) => repo === "" || t.repo === repo);
      const visible = shown.filter((t) => isActive(t) || now - t.updatedAt < 7 * DAY);
      const current = shown.find((t) => t.key === selected) ?? visible.find(isActive) ?? visible[0];
      const open = (key) => { setClosed(false); onSelect(key); };
      const detail = current && !closed;
      const watch = data.watch ?? {};
      const asking = (field) => Object.entries(watch).filter(([r, w]) => (repo === "" || r === repo) && (Array.isArray(w[field]) ? w[field].length > 0 : w[field] === true)).map(([r]) => r);
      const openOf = (origin) => shown.filter((t) => isActive(t) && originOf(t) === origin).length;
      const health = data.health;
      const status = data.paused ? { tone: "hold", label: "Paused" } : health.pollError ? { tone: "bad", label: "Polling failed" } : { tone: "done", label: "Watching" };
      const toggle = async () => { try { await act({ action: data.paused ? "resume" : "pause" }); } catch { /* the banner shows the poll error */ } };
      const owners = [...new Set(repos.map((r) => r.split("/")[0]))];
      const broken = Object.entries(watch).filter(([, w]) => w.error);
      return h("section", { className: "tsa", "aria-label": "Superagent", onKeyDown: (event) => {
        if (event.key === "Escape" && detail && !event.target.matches("input,textarea,select,[contenteditable=true]")) {
          event.stopPropagation();
          if (wide) setWide(false);
          else setClosed(true);
        }
      } },
        h("style", null, CSS),
        h("header", { className: "tsa-head" },
          h("div", { className: "tsa-row" },
            back && h(IconButton, { d: ICON.back, label: "Back to conversation", onClick: back }),
            h("label", { className: "tsa-pick" }, h("span", { className: "tsa-sr" }, "Repositories"),
              h("select", { value: repo, onChange: (e) => setRepo(e.target.value) },
                h("option", { value: "" }, `${owners.length === 1 ? `${owners[0]} / ` : ""}all repos`),
                repos.map((r) => h("option", { key: r, value: r }, r))),
              svg(ICON.down, 14)),
            h(Pill, status),
            h("span", { className: "tsa-muted", role: "status" }, [health.lastPollAt ? `checked ${ago(health.lastPollAt, now)}` : "not checked yet", data.config.botLogin].join(" · ")),
            h("span", { className: "tsa-grow" }),
            toggleScreen && h(IconButton, { d: covered ? ICON.aside : ICON.expand, label: covered ? "Back beside the chat" : "Full screen with chat", onClick: toggleScreen }),
            h(IconButton, { d: data.paused ? ICON.resume : ICON.pause, label: data.paused ? "Resume" : "Pause", onClick: toggle }),
            h(IconButton, { d: ICON.add, label: "Ask on an issue", onClick: () => setAdding(!adding), pressed: adding })),
          h("div", { className: "tsa-row", style: { flexWrap: "wrap" } },
            h(Watch, { label: "Fix CI", repos: asking("ci"), open: openOf("ci") }),
            h(Watch, { label: "Review PRs", repos: asking("pullRequests"), open: openOf("review") }),
            h(Watch, { label: "Reply to issues", repos: asking("issues"), open: openOf("reply") }),
            h("span", { className: "tsa-grow" }),
            [["working", "run", shown.filter((t) => t.stage === "running").length], ["waiting", "hold", shown.filter((t) => t.stage === "queued" || t.stage === "waiting").length], ["done", "done", shown.filter((t) => t.stage === "done" && now - t.updatedAt < DAY).length]]
              .map(([word, tone, n]) => h("span", { key: word, className: `tsa-tally is-${tone}` }, h("i"), h("b", null, n), word)))),
        error && h("p", { className: "tsa-banner is-bad", role: "alert" }, `Cannot reach the Superagent: ${error.message}`),
        !error && (health.pollError || health.tickError) && h("p", { className: "tsa-banner is-bad", role: "status" }, health.pollError ? `GitHub polling failed ${health.pollFailures}× in a row: ${health.pollError}` : `Engine error: ${health.tickError}`),
        broken.map(([r, w]) => h("p", { key: r, className: "tsa-banner is-bad", role: "status" }, `${r}: WORKFLOW.md cannot be read (${w.error}); keeping what it said before.`)),
        data.effects.failed.length > 0 && h("p", { className: "tsa-banner", role: "status" }, `${data.effects.failed.length} GitHub write${data.effects.failed.length > 1 ? "s" : ""} gave up: `, data.effects.failed.slice(-3).map((e) => `${e.kind} on ${e.taskKey}${e.error ? ` (${e.error.slice(0, 80)})` : ""}`).join("; ")),
        h("div", { className: "tsa-body", "data-card": detail || undefined },
          h("div", { className: "tsa-inbox tack-canvas", "aria-label": "Tasks" },
            adding && h(NewTask, { repos: repo === "" ? repos : [repo], config: data.config, onDone: (key) => { setAdding(false); open(key); } }),
            visible.length === 0 && h("p", { className: "tsa-empty" }, `Nothing here yet. Tack works where a repository's WORKFLOW.md asks it to (watch:), and wherever someone mentions ${data.config.trigger}.`),
            (repo === "" ? repos : [repo]).map((r) => {
              const own = visible.filter((t) => t.repo === r).sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || b.updatedAt - a.updatedAt);
              return own.length === 0 ? null : h("div", { key: r, className: "tsa-group" },
                h("div", { className: "tsa-label" }, r.split("/")[1] ?? r, h("span", null, own.filter(isActive).length || "")),
                own.map((t) => h(TaskCard, { key: t.key, task: t, now, active: detail && current?.key === t.key, onSelect: open })));
            })),
          detail && h("aside", { className: "tack-detail", "data-full": wide || undefined, "aria-label": "Task details" },
            h("header", null, h("b", null, current.key),
              h(IconButton, { d: wide ? ICON.restore : ICON.expand, label: wide ? "Restore card" : "Expand details", onClick: () => setWide(!wide) }),
              h(IconButton, { d: ICON.close, label: "Close details", onClick: () => { setWide(false); setClosed(true); } })),
            h("div", { className: "tack-detail-body", key: current.key }, h(TaskDetail, { task: current, now, act })))));
    }

    /** The pane's state: one snapshot for the right sidebar tab and the main panel; the session's own task first. */
    function SuperagentPane({ sessionId, back, covered, toggleScreen, chat }) {
      const [state, refresh] = useSnapshot();
      const [selected, onSelect] = useState("");
      const [adding, setAdding] = useState(false);
      const [repo, setRepo] = useState("");
      const data = state.value;
      const own = data?.tasks.find((t) => sessionId !== undefined && t.sessionId === sessionId);
      const act = async (body) => { const result = await post(body); refresh(); return result; };
      return h("div", { className: "tsa-seat" },
        h(SuperagentView, { data, error: state.error, now: Date.now(), selected: selected || own?.key || "", onSelect, act, back, adding, setAdding, repo, setRepo, covered, toggleScreen }),
        chat && h("div", { className: "tack-chat" }, chat));
    }

    function SuperagentPanel({ showConversation }) { return h(SuperagentPane, { back: showConversation }); }
    function SuperagentTab({ sessionId, useTabInfo, renderSlot, toggleScreen }) {
      const covered = useTabInfo?.().sidebar.fullscreen ?? false;
      return h(SuperagentPane, { sessionId, covered, toggleScreen, chat: covered && renderSlot?.(CHAT_SLOT, {}) });
    }

    function SuperagentIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("path", { d: "M12 3v3M6 8h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM9 13h.01M15 13h.01M9.5 16.5h5" }));
    }

    function SuperagentMain({ renderSlot }) { return renderSlot(PANEL_SLOT, {}); }

    return {
      inject: ["slots", "layout", "sidebarRight", "sidebarRightTabs"],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: "@tack/superagent", kind: "superagent", priority: "extension", title: () => "Superagent",
          guide: [{ id: "superagent", order: 41, title: () => "Superagent", description: () => "What Tack does on GitHub: CI fixes, reviews, replies", icon: SuperagentIcon }] }), "tack-superagent: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: "@tack/superagent",
          children: { [CHAT_SLOT]: { kind: "single", scope: "session" } },
          inject: () => ({ toggleScreen: (event) => togglePluginFullscreen(ctx.sidebarRight, event) }) }, SuperagentTab));
        ctx.slots.inject(CHAT_SLOT, () => ctx.slots.register({ name: CHAT_SLOT }, (props) => h(ChatDock, props)));
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "tack-superagent", children: { [PANEL_SLOT]: { kind: "single", scope: "session-maybe" } } }, SuperagentMain));
        ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register({ name: PANEL_SLOT, inject: () => ({ showConversation: () => ctx.layout.selectPanel(null) }) }, SuperagentPanel));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "tack-superagent", label: "Superagent", order: 13 }, SuperagentIcon));
      },
      /** For tests: the views render from plain data. */
      views: { SuperagentView, TaskDetail, stageOf, steps, stripAnsi },
    };
  },
});
