# How Tack works

Tack's plugins are built on a few rules. Each page of this guide shows how one
plugin applies them, and a new plugin follows them too.

**DeepSeek Harness stays as published.** Tack adds plugins, profiles and a
brand on top. It does not fork or patch DSH, and it uses DSH's public APIs:
sessions, background jobs, session projections, storage domains, the
right sidebar. When DSH reserves an API for its own packages (for example
`appendPluginRecord`), Tack does without it.

**One route to compute.** Every computation goes through molq to one
registered cluster (Lavas). `tack compute register` registers that cluster
once in molq's global registry, so every session and process sees it.
`$TACK_HOME/compute.json` is Tack's only compute configuration. Plugins and
the workers they start submit with `@tack/compute`: the `compute_*` tools
or `tack compute submit`. They never build molq command lines, read cluster
definitions, or run work on the local machine.

**Every task belongs to a session.** A compute job, an autodev run, a
superagent task, a taskforge item or a research execution is a background job
owned by one DSH session.
- Started from a conversation: it belongs to that conversation.
- Started from the panel or the command line: it opens a new session with a
  title.
- Started by a worker: the worker inherits its parent session as
  `$TACK_SESSION_ID`.

The session's Jobs control lists the task, `job_wait` follows it, and the
agent is told when it ends. Opening the session opens the task's
right-sidebar tab, because the `tackTasks` projection reads the job events
DSH already logs.

**Unfinished work resumes on start only when asked.** A plugin that does work
itself takes `resumeOnStart` in its row config, a plain DSH loader key set in
a patch like any other (`- id: tack-superagent` / `config: { resumeOnStart:
true }`). It is off by default.
- On: what was running or queued when `tack web` stopped carries on when it
  starts again: superagent tasks, taskforge batches, autodev runs.
- Off: that work is left stopped (a superagent task blocked, a batch stopped,
  a run interrupted) until someone runs it again.
- Either way, new events are handled.
- Compute jobs and research executions run outside Tack. They are always
  followed again after a restart, so they take no flag.

**The backend is the single source of truth.** Plugins run in `tack web`, and
their state lives there: storage domains, or files only `tack web` writes.
The browser tabs and panels, the agent's tools and the `tack <plugin>`
commands are all clients of that one backend. A command starts `tack web`
when none is running. It never keeps its own copy of a task.

**Records stay in the workspace.** Runs are also written to the session's
workspace in molab's format (`@tack/lab`), so they can be browsed, rerun and
traced outside Tack.

**Plugin views are views of those records.** Every plugin panel and
right-sidebar tab draws the same two graphs over what `@tack/lab` wrote:
- **Knowledge** (the big picture): documents and their real links, which
  explain why the next run happens.
- **Workflow** (step by step): one execution's tasks as a left-to-right
  FlowGram.

Only the main line is drawn until a node is selected. Where you are in the
workspace (project, experiment, run, attempt) is the breadcrumb in the
header. `scripts/plugin-viewers/build.mjs` adds the shared viewer to each
plugin's browser client at build time. With a Molab web checkout beside
Tack, or at `MOLAB_WEB_ROOT`, it bundles Molab's FlowGram document builder,
knowledge palette and full-graph viewer. Without one, the views use their
own layout and offer no full graph.

**Plugins share code, not processes.** `@tack/devkit` holds what the
development plugins share: the client for `tack web` and opening sessions.
Each plugin declares its own tools, its `tack` command, its HTTP route
under `/api/`, and the right-sidebar tab named after its job kind.
