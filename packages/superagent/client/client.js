/* Superagent panel: the GitHub tasks Tack is working on. DSH supplies React through its browser module table: no second React root, no bundler. */
window.__ModuleLoader__.load({
  id: "@tack/superagent",
  factory: (require) => {
    const React = require("react");
    const { createElement: h, useEffect, useState } = React;
    /* Plugin viewer */
    const ENDPOINT = "api/superagent";
    const PANEL_SLOT = "tack.superagent.panel";
    const POLL_MS = 3000;

    const CSS = `
.tsa { --tsa-bg:#f7f7f4; --tsa-surface:#fff; --tsa-soft:#efefe9; --tsa-line:#dcdcd3; --tsa-ink:#16181d; --tsa-muted:#666a72; --tsa-faint:#a9aba4;
  --tsa-blue:#1f4fd8; --tsa-green:#17795a; --tsa-amber:#a3620c; --tsa-red:#b3372f; --tsa-ring:#1f4fd822;
  --tsa-mono:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;
  display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; width:100%; height:100%; overflow:hidden;
  padding-top:var(--dsh-frame-top-clearance,0px); background:var(--tsa-bg); color:var(--tsa-ink); font:13px/1.5 system-ui,-apple-system,"Segoe UI","PingFang SC","Noto Sans SC",sans-serif; }
@media (prefers-color-scheme: dark) { html:not(.light):not([data-theme="light"]) .tsa { --tsa-bg:#121317; --tsa-surface:#1a1c21; --tsa-soft:#22252b; --tsa-line:#30333a; --tsa-ink:#e8e9ec; --tsa-muted:#9a9ea7; --tsa-faint:#5d6169; --tsa-blue:#7f9cff; --tsa-green:#4cc29a; --tsa-amber:#e0a246; --tsa-red:#ef7d74; --tsa-ring:#7f9cff33; } }
html.dark .tsa, html[data-theme="dark"] .tsa { --tsa-bg:#121317; --tsa-surface:#1a1c21; --tsa-soft:#22252b; --tsa-line:#30333a; --tsa-ink:#e8e9ec; --tsa-muted:#9a9ea7; --tsa-faint:#5d6169; --tsa-blue:#7f9cff; --tsa-green:#4cc29a; --tsa-amber:#e0a246; --tsa-red:#ef7d74; --tsa-ring:#7f9cff33; }
.tsa * { box-sizing:border-box; }
.tsa h1,.tsa h2,.tsa h3,.tsa p { margin:0; }
.tsa button,.tsa textarea,.tsa select,.tsa input { font:inherit; color:inherit; }
.tsa button { cursor:pointer; }
.tsa button:disabled { opacity:.45; cursor:default; }
.tsa a { color:var(--tsa-blue); text-decoration:none; }
.tsa a:hover { text-decoration:underline; }
.tsa :focus-visible { outline:2px solid var(--tsa-blue); outline-offset:2px; }
.tsa-head { display:flex; align-items:center; flex-wrap:wrap; gap:10px 12px; padding:14px 20px; border-bottom:1px solid var(--tsa-line); background:var(--tsa-surface); }
.tsa-head h1 { font-size:15px; font-weight:650; }
.tsa-grow { flex:1; }
.tsa-body { flex:1; min-height:0; display:grid; grid-template-columns:minmax(280px,380px) 1fr; }
.tsa-col { min-height:0; overflow:auto; padding:16px 20px; }
.tsa-col + .tsa-col { border-left:1px solid var(--tsa-line); }
.tsa-eyebrow { font-size:11px; font-weight:600; letter-spacing:.06em; text-transform:uppercase; color:var(--tsa-muted); margin:4px 0 10px; }
.tsa-card { background:var(--tsa-surface); border:1px solid var(--tsa-line); border-radius:10px; padding:12px 14px; margin-bottom:10px; }
button.tsa-card { display:block; width:100%; text-align:left; }
.tsa-card.is-active { border-color:var(--tsa-blue); box-shadow:0 0 0 3px var(--tsa-ring); }
.tsa-row { display:flex; align-items:center; gap:8px; min-width:0; }
.tsa-key { font-weight:600; font-family:var(--tsa-mono); font-size:12.5px; white-space:nowrap; }
.tsa-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.tsa-tag { font-size:11px; padding:1px 7px; border-radius:99px; background:var(--tsa-soft); color:var(--tsa-muted); white-space:nowrap; }
.tsa-tag.is-warn { color:var(--tsa-amber); }
.tsa-tag.is-bad { color:var(--tsa-red); }
.tsa-meta { color:var(--tsa-muted); font-size:12px; }
.tsa-mono { font-family:var(--tsa-mono); font-size:12px; }
.tsa-btn { border:1px solid var(--tsa-line); background:var(--tsa-surface); border-radius:7px; padding:4px 11px; white-space:nowrap; }
.tsa-btn:hover:not(:disabled) { border-color:var(--tsa-faint); }
.tsa-btn.is-primary { background:var(--tsa-blue); border-color:var(--tsa-blue); color:#fff; }
.tsa-btn.is-danger { color:var(--tsa-red); }
.tsa-tabs { display:flex; gap:4px; margin-bottom:10px; }
.tsa-tab { border:1px solid transparent; background:none; border-radius:7px; padding:2px 10px; color:var(--tsa-muted); }
.tsa-tab[aria-selected="true"] { border-color:var(--tsa-line); background:var(--tsa-surface); color:var(--tsa-ink); font-weight:600; }
.tsa-form { display:grid; gap:8px; }
.tsa-form label { display:grid; gap:4px; font-size:12px; color:var(--tsa-muted); }
.tsa-form textarea, .tsa-form select, .tsa-form input { width:100%; border:1px solid var(--tsa-line); border-radius:7px; background:var(--tsa-bg); padding:6px 8px; }
.tsa-form textarea { min-height:90px; resize:vertical; }
.tsa-form-row { display:grid; grid-template-columns:1fr 110px; gap:8px; }
.tsa-error { color:var(--tsa-red); }
.tsa-dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--tsa-faint); }
.tsa-dot.is-running, .tsa-dot.is-preparing { background:var(--tsa-blue); animation:tsa-pulse 1.6s ease-in-out infinite; }
.tsa-dot.is-waiting { background:var(--tsa-amber); }
.tsa-dot.is-review { background:var(--tsa-green); }
.tsa-dot.is-done { background:var(--tsa-green); }
.tsa-dot.is-blocked, .tsa-dot.is-failed { background:var(--tsa-red); }
@keyframes tsa-pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .tsa-dot.is-running, .tsa-dot.is-preparing { animation:none; } }
.tsa-grid { display:grid; grid-template-columns:max-content 1fr; gap:4px 14px; margin-top:12px; }
.tsa-grid dt { color:var(--tsa-muted); font-size:12px; }
.tsa-grid dd { margin:0; min-width:0; overflow-wrap:anywhere; }
.tsa-section { margin-top:18px; }
.tsa-text { white-space:pre-wrap; overflow-wrap:anywhere; }
.tsa-pre { margin:6px 0 0; max-height:260px; overflow:auto; background:var(--tsa-soft); border-radius:8px; padding:8px 10px; font-family:var(--tsa-mono); font-size:11.5px; white-space:pre-wrap; overflow-wrap:anywhere; }
.tsa-log { margin-top:6px; max-height:300px; overflow:auto; background:var(--tsa-soft); border-radius:8px; padding:6px 10px; font-family:var(--tsa-mono); font-size:11.5px; }
.tsa-log > div { display:grid; grid-template-columns:64px 72px 1fr; gap:8px; padding:2px 0; }
.tsa-log .is-message { color:var(--tsa-ink); }
.tsa-log span:nth-child(-n+2) { color:var(--tsa-muted); }
.tsa-log span:last-child { white-space:pre-wrap; overflow-wrap:anywhere; }
.tsa-table { width:100%; border-collapse:collapse; margin-top:6px; }
.tsa-table th { text-align:left; font-weight:500; font-size:11.5px; color:var(--tsa-muted); padding:4px 6px; }
.tsa-table td { padding:6px; border-top:1px solid var(--tsa-line); vertical-align:top; }
.tsa-notes { list-style:none; margin:6px 0 0; padding:0; display:grid; gap:8px; }
.tsa-notes li { border-left:2px solid var(--tsa-line); padding-left:10px; }
.tsa-empty { color:var(--tsa-muted); padding:24px 0; }
.tsa-banner { margin:12px 20px 0; padding:10px 14px; border-radius:8px; background:var(--tsa-soft); }
.tsa-banner.is-bad { color:var(--tsa-red); }
.tsa-off { max-width:640px; margin:40px auto; padding:0 20px; display:grid; gap:12px; }
@media (max-width: 760px) { .tsa-body { grid-template-columns:1fr; overflow:auto; } .tsa-col { overflow:visible; } .tsa-col + .tsa-col { border-left:0; border-top:1px solid var(--tsa-line); } }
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
    const ACTIVE = ["queued", "preparing", "running", "waiting"];
    const isActive = (task) => ACTIVE.includes(task.stage);

    /** A word for the dot colour and a sentence for the stage. */
    function stageOf(task, now) {
      switch (task.stage) {
        case "running": return { dot: "running", label: task.live ? `Working · ${task.live.driver} · attempt ${task.live.attempt}` : "Working" };
        case "preparing": return { dot: "preparing", label: "Preparing checkout" };
        case "queued":
          if (task.nextRunAt && task.nextRunAt > now) return { dot: "queued", label: `Retrying in ${span(task.nextRunAt - now)}` };
          return { dot: "queued", label: "Queued" };
        case "waiting":
          if (task.waitingOn === "ci") return { dot: "waiting", label: "Waiting for CI" };
          if (task.waitingOn === "review") return { dot: "review", label: "Ready for review" };
          return { dot: "waiting", label: "Waiting for a person" };
        case "done": return { dot: "done", label: "Done" };
        case "blocked": return { dot: "blocked", label: "Blocked" };
        case "failed": return { dot: "failed", label: "Failed" };
        case "cancelled": return { dot: "cancelled", label: "Cancelled" };
        default: return { dot: task.stage, label: task.stage };
      }
    }

    function webOrigin(task) {
      try { return new URL(task.url).origin; } catch { return "https://github.com"; }
    }
    const prUrl = (task) => `${webOrigin(task)}/${task.repo}/pull/${task.prNumber}`;
    const branchUrl = (task) => `${webOrigin(task)}/${task.repo}/tree/${task.branch}`;
    const commitUrl = (task) => `${webOrigin(task)}/${task.repo}/commit/${task.pushedSha}`;
    const link = (href, text) => h("a", { href, target: "_blank", rel: "noreferrer" }, text);

    const KIND = { mention: "mention", labeled: "label", review: "review", checks_failed: "CI failed", checks_passed: "CI passed", enqueue: "from Tack", merged: "merged", closed: "closed" };
    const OUTCOME = { ready: "pushed", waiting: "asked a person", blocked: "blocked", failed: "failed", interrupted: "interrupted", stalled: "stalled" };
    const EVENT = { message: "says", command: "runs", file: "edits", tool: "tool", turn: "turn", error: "error" };

    function Dot({ kind }) { return h("span", { className: `tsa-dot is-${kind}`, "aria-hidden": true }); }

    // ── pieces ───────────────────────────────────────────────────────────────
    function TaskRow({ task, active, now, onSelect }) {
      const stage = stageOf(task, now);
      return h("button", { className: `tsa-card ${active ? "is-active" : ""}`, onClick: () => onSelect(task.key), "aria-pressed": active },
        h("div", { className: "tsa-row" },
          h(Dot, { kind: stage.dot }),
          h("span", { className: "tsa-key" }, `${task.repo.split("/")[1] ?? task.repo}#${task.number}`),
          h("span", { className: "tsa-title" }, task.title),
        ),
        h("div", { className: "tsa-meta", style: { marginTop: 4 } },
          stage.label,
          task.prNumber !== undefined && !task.isPr ? ` · PR #${task.prNumber}` : "",
          ` · ${ago(task.updatedAt, now)}`));
    }

    function NewTask({ config, onDone }) {
      const [repo, setRepo] = useState(config.repos[0] ?? "");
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
      return h("form", { className: "tsa-card tsa-form", onSubmit: submit, "aria-label": "New task" },
        h("div", { className: "tsa-form-row" },
          h("label", null, "Repository", h("select", { value: repo, onChange: (e) => setRepo(e.target.value) }, config.repos.map((r) => h("option", { key: r, value: r }, r)))),
          h("label", null, "Issue / PR #", h("input", { value: number, inputMode: "numeric", onChange: (e) => setNumber(e.target.value.replace(/[^0-9]/g, "")) }))),
        h("label", null, "What to do", h("textarea", { value: instruction, placeholder: "Fix the failing test in …", onChange: (e) => setInstruction(e.target.value) })),
        h("label", null, "Worker", h("select", { value: driver, onChange: (e) => setDriver(e.target.value) }, ["codex", "claude"].map((d) => h("option", { key: d, value: d }, d === "codex" ? "Codex" : "Claude Code")))),
        error && h("p", { className: "tsa-error", role: "alert" }, error),
        h("div", { className: "tsa-row" },
          h("button", { className: "tsa-btn is-primary", type: "submit", disabled: busy }, busy ? "Queuing…" : "Queue task"),
          h("span", { className: "tsa-meta" }, `Same as commenting ${config.trigger} on the issue.`)));
    }

    function TaskDetail({ task, now, act }) {
      const stage = stageOf(task, now);
      const [error, setError] = useState("");
      const run = async (action, confirmText) => {
        if (confirmText && !window.confirm(confirmText)) return;
        setError("");
        try { await act({ action, task: task.key }); } catch (cause) { setError(cause.message); }
      };
      const history = [...task.history].reverse();
      const notes = [...task.notes].reverse();
      return h("article", { "aria-label": `Task ${task.key}` },
        h("div", { className: "tsa-row" },
          h(Dot, { kind: stage.dot }),
          h("h2", { className: "tsa-key", style: { fontSize: 14 } }, task.key),
          h("span", { className: "tsa-tag" }, stage.label),
          h("span", { className: "tsa-grow" }),
          task.stage !== "running" && task.stage !== "done" && h("button", { className: "tsa-btn", onClick: () => run("retry") }, "Run again"),
          isActive(task) && h("button", { className: "tsa-btn is-danger", onClick: () => run("cancel", `Stop working on ${task.key}? The checkout is removed; the branch and pull request stay.`) }, "Cancel")),
        h("p", { style: { marginTop: 6, fontSize: 14 } }, task.url ? link(task.url, task.title) : task.title),
        error && h("p", { className: "tsa-error", role: "alert" }, error),
        h("dl", { className: "tsa-grid" },
          h("dt", null, "Pull request"), h("dd", null, task.prNumber !== undefined ? link(prUrl(task), `#${task.prNumber}`) : "not yet"),
          h("dt", null, "Branch"), h("dd", { className: "tsa-mono" }, task.branch ? link(branchUrl(task), task.branch) : "—", task.base ? ` ← ${task.base}` : ""),
          h("dt", null, "Last push"), h("dd", { className: "tsa-mono" }, task.pushedSha ? link(commitUrl(task), task.pushedSha.slice(0, 10)) : "—"),
          h("dt", null, "Worker"), h("dd", null, task.driver === "codex" ? "Codex" : "Claude Code", task.session ? h("span", { className: "tsa-meta tsa-mono" }, ` · session ${task.session.ref.slice(0, 12)}`) : ""),
          h("dt", null, "Attempts"), h("dd", null, `${task.attempts}`, task.failures > 0 ? h("span", { className: "tsa-tag is-bad", style: { marginLeft: 6 } }, `${task.failures} failed in a row`) : "", task.transientFailures ? h("span", { className: "tsa-tag is-warn", style: { marginLeft: 6 } }, `${task.transientFailures} GitHub/network retries`) : ""),
          h("dt", null, "Updated"), h("dd", null, `${ago(task.updatedAt, now)} · started ${ago(task.createdAt, now)}`),
          task.workspace && h("dt", null, "Checkout"), task.workspace && h("dd", { className: "tsa-mono tsa-meta" }, task.workspace)),
        task.summary && h("div", { className: "tsa-section" }, h("h3", { className: "tsa-eyebrow" }, "Latest summary"), h("p", { className: "tsa-text" }, task.summary)),
        task.lastError && h("div", { className: "tsa-section" }, h("h3", { className: "tsa-eyebrow" }, "Last error"), h("pre", { className: "tsa-pre tsa-error" }, task.lastError)),
        task.live && h("div", { className: "tsa-section" },
          h("h3", { className: "tsa-eyebrow" }, `Live · ${task.live.driver} · attempt ${task.live.attempt} · ${span(now - task.live.startedAt)}`),
          task.live.events.length === 0 ? h("p", { className: "tsa-meta" }, "Starting the worker…") :
            h("div", { className: "tsa-log", role: "log" }, task.live.events.slice().reverse().map((e, i) => h("div", { key: `${e.at}-${i}`, className: e.type === "message" ? "is-message" : "" },
              h("span", null, clock(e.at)), h("span", null, EVENT[e.type] ?? e.type), h("span", null, stripAnsi(e.text ?? "").trim().slice(0, 600)))))),
        h("div", { className: "tsa-section" },
          h("h3", { className: "tsa-eyebrow" }, `Requests · ${task.notes.length}`),
          notes.length === 0 ? h("p", { className: "tsa-meta" }, "None.") :
            h("ul", { className: "tsa-notes" }, notes.map((n) => h("li", { key: n.triggerId },
              h("div", { className: "tsa-meta" }, `${KIND[n.kind] ?? n.kind}${n.actor ? ` · @${n.actor}` : ""} · ${ago(n.at, now)}`, task.pending.includes(n.triggerId) ? h("span", { className: "tsa-tag is-warn", style: { marginLeft: 6 } }, "not handled yet") : ""),
              n.body && h("div", { className: "tsa-text" }, n.body.length > 500 ? `${n.body.slice(0, 500)}…` : n.body))))),
        h("div", { className: "tsa-section" },
          h("h3", { className: "tsa-eyebrow" }, `Attempts · ${task.history.length}`),
          history.length === 0 ? h("p", { className: "tsa-meta" }, "No attempt yet.") :
            h("table", { className: "tsa-table" },
              h("thead", null, h("tr", null, ["#", "Worker", "Outcome", "Turns", "Time", "Notes"].map((c) => h("th", { key: c }, c)))),
              h("tbody", null, history.map((a) => h("tr", { key: `${a.n}-${a.startedAt}` },
                h("td", { className: "tsa-mono" }, a.n),
                h("td", null, a.driver),
                h("td", null, a.endedAt === undefined ? "running" : OUTCOME[a.outcome] ?? a.outcome ?? "—"),
                h("td", null, a.turns),
                h("td", { className: "tsa-meta" }, span((a.endedAt ?? now) - a.startedAt)),
                h("td", { className: a.error ? "tsa-error" : "" }, (a.error ?? a.summary ?? "").slice(0, 280))))))));
    }

    function Off({ error, showConversation }) {
      return h("div", { className: "tsa-off" },
        h("div", { className: "tsa-row" },
          h("button", { className: "tsa-btn", onClick: showConversation, "aria-label": "Back to conversation" }, "←"),
          h("h1", { style: { fontSize: 15 } }, "Superagent")),
        error?.status === 404
          ? h(React.Fragment, null,
            h("p", null, "The Superagent is installed but switched off in this Tack. It turns GitHub mentions into pull requests: someone with write access comments ", h("code", null, "@tack …"), " on an issue, Tack works on it in its own checkout and opens the pull request."),
            h("p", null, "Switch it on with a deployment patch and restart:"),
            h("pre", { className: "tsa-pre" }, "# enable.yml\n- id: tack-superagent\n  disabled: false\n  config:\n    repos: [your-org/your-repo]\n    auth: token\n    github:\n      tokenFile: ~/.config/tack/superagent/github-token\n    webhookPath: \"\"        # poll only\n\ntack web --patch enable.yml"))
          : h("p", { className: error ? "tsa-error" : "tsa-meta", role: error ? "alert" : "status" }, error ? error.message : "Loading…"));
    }

    /** Everything below the data source: pure in its inputs, so it renders the same in tests. */
    function SuperagentView({ data, error, now, selected, onSelect, act, showConversation, adding, setAdding }) {
      const [filter, setFilter] = useState("active");
      if (!data) return h("div", { className: "tsa" }, h("style", null, CSS), h(Off, { error, showConversation }));
      const tasks = data.tasks;
      const shown = tasks.filter((t) => (filter === "active" ? isActive(t) : !isActive(t)));
      const current = tasks.find((t) => t.key === selected) ?? shown[0] ?? tasks[0];
      const health = data.health;
      const toggle = async () => { try { await act({ action: data.paused ? "resume" : "pause" }); } catch { /* the banner shows the poll error */ } };
      return h("div", { className: "tsa" },
        h("style", null, CSS),
        h("header", { className: "tsa-head" },
          h("button", { className: "tsa-btn", onClick: showConversation, "aria-label": "Back to conversation", title: "Back to conversation" }, "←"),
          h("h1", null, "Superagent"),
          h("span", { className: "tsa-tag", title: `Comment ${data.config.trigger} or add the "${data.config.label}" label` }, data.config.trigger),
          data.config.repos.map((r) => h("span", { key: r, className: "tsa-tag tsa-mono" }, r)),
          h("span", { className: "tsa-grow" }),
          h("span", { className: "tsa-meta", role: "status" },
            data.paused ? "Paused" : `${data.running}/${data.maxWorkers} working`,
            data.config.pollIntervalMs > 0 && health.lastPollAt ? ` · polled ${ago(health.lastPollAt, now)}` : "",
            data.config.webhook ? " · webhook" : ""),
          h("button", { className: `tsa-btn ${data.paused ? "is-primary" : ""}`, onClick: toggle }, data.paused ? "Resume" : "Pause"),
          h("button", { className: "tsa-btn", onClick: () => setAdding(!adding), "aria-expanded": adding }, adding ? "Close" : "New task")),
        error && h("p", { className: "tsa-banner is-bad", role: "alert" }, `Cannot reach the Superagent: ${error.message}`),
        !error && (health.pollError || health.tickError) && h("p", { className: "tsa-banner is-bad", role: "status" }, health.pollError ? `GitHub polling failed ${health.pollFailures}× in a row: ${health.pollError}` : `Engine error: ${health.tickError}`),
        data.effects.failed.length > 0 && h("p", { className: "tsa-banner", role: "status" }, `${data.effects.failed.length} GitHub write${data.effects.failed.length > 1 ? "s" : ""} gave up: `, data.effects.failed.slice(-3).map((e) => `${e.kind} on ${e.taskKey}${e.error ? ` (${e.error.slice(0, 80)})` : ""}`).join("; ")),
        h("div", { className: "tsa-body" },
          h("section", { className: "tsa-col", "aria-label": "Tasks" },
            adding && h(NewTask, { config: data.config, onDone: (key) => { setAdding(false); onSelect(key); } }),
            h("div", { className: "tsa-tabs", role: "tablist" },
              [["active", "Active", tasks.filter(isActive).length], ["finished", "Finished", tasks.filter((t) => !isActive(t)).length]].map(([id, label, count]) =>
                h("button", { key: id, className: "tsa-tab", role: "tab", "aria-selected": filter === id, onClick: () => setFilter(id) }, `${label} · ${count}`))),
            shown.length === 0 && h("p", { className: "tsa-empty" }, filter === "active"
              ? `Nothing in progress. Comment "${data.config.trigger} …" on an issue in ${data.config.repos.join(", ") || "a configured repository"}, or use New task.`
              : "No finished task yet."),
            shown.map((t) => h(TaskRow, { key: t.key, task: t, now, active: current?.key === t.key, onSelect }))),
          h("section", { className: "tsa-col", "aria-label": "Task detail" },
            current ? h(TaskDetail, { key: current.key, task: current, now, act }) : h("p", { className: "tsa-empty" }, "Select a task."))));
    }

    function SuperagentPanel({showConversation}) {
      return h(SuperagentTab,{back:showConversation,full:true});
    }

    function SuperagentTab({sessionId,full,back}) {
      const [state,refresh]=useSnapshot();
      const [selected,onSelect]=useState("");
      const [manage,setManage]=useState(false);
      const [adding,setAdding]=useState(false);
      const data=state.value;
      const tasks=(data?.tasks||[]).filter(t=>full || t.sessionId===sessionId);
      const task=tasks.find(t=>t.key===selected)||tasks.find(isActive)||tasks[0];
      const request=useJournal(task && ENDPOINT+"?"+new URLSearchParams({task:task.key,journal:"1"}),data);
      const journal=request.data?.journal;
      const now=Date.now();
      const act=async body=>{const result=await post(body);refresh();return result};
      if(manage && full)return h(SuperagentView,{data,error:state.error,now,selected,onSelect,act,showConversation:()=>setManage(false),adding,setAdding});
      const empty=state.error?.message || request.error || (!data?"Loading…":task?"No attempt journal recorded.":!full?"No task belongs to this session.":
        data.config.repos.length?"No tasks recorded.":"No GitHub repository connected.");
      return h("div",{className:"tsa"},h("style",null,CSS),
        h(WorkflowView,{key:task?.key,title:"Superagent",back,journal,empty:h("div",null,h("b",null,empty),
          full && !task && action("Manage tasks",()=>setManage(true))),
          crumb:picker("Task",tasks.map(t=>({id:t.key,label:t.key})),task?.key,onSelect),
          meta:journal?.execution || (data?.paused?"Paused":"Attempts"),
          actions:full && action("Manage",()=>setManage(true)),details:task && h(TaskDetail,{task,now,act}),
          summary:task && summaryLine(task.key,task.title,stageOf(task,now).label)}));
    }

    function SuperagentIcon() {
      return h("svg", { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("circle", { cx: 6, cy: 6, r: 2.2 }),
        h("circle", { cx: 6, cy: 18, r: 2.2 }),
        h("circle", { cx: 18, cy: 12, r: 2.2 }),
        h("path", { d: "M6 8.2v7.6M8.2 6h3.3a4 4 0 0 1 4 4v-.2M15.8 12H8.2" }));
    }

    function SuperagentMain({ renderSlot }) { return renderSlot(PANEL_SLOT, {}); }

    return {
      inject: ["slots", "layout", "sidebarRightTabs"],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: "@tack/superagent", kind: "superagent", priority: "extension", title: () => "Superagent" }), "tack-superagent: tab type");
        ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({ name: "sidebar.right.pane.tab", key: "@tack/superagent" }, SuperagentTab));
        ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: "tack-superagent", children: { [PANEL_SLOT]: { kind: "single", scope: "session-maybe" } } }, SuperagentMain));
        ctx.slots.inject(PANEL_SLOT, () => ctx.slots.register({ name: PANEL_SLOT, inject: () => ({ showConversation: () => ctx.layout.selectPanel(null) }) }, SuperagentPanel));
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: "tack-superagent", label: "Superagent", order: 13 }, SuperagentIcon));
      },
      /** For tests: the views render from plain data. */
      views: { SuperagentView, TaskDetail, stageOf, stripAnsi },
    };
  },
});
