# How Tack works

Tack's plugins are built on a few rules. Each page of this guide shows how one
plugin applies them, and a new plugin follows them too.

**DeepSeek Harness stays as published.** Tack adds plugins, profiles and a
brand on top. It does not fork or patch DSH, and it uses DSH's public APIs:
sessions, background jobs, session projections, storage domains, the
right sidebar. When DSH reserves an API for its own packages (for example
`appendPluginRecord`), Tack does without it.

**One route to compute.** Every job is submitted with molq. Clusters, budgets,
queues, accounts and presets are molq's configuration on this machine; Tack
names no cluster, asks molq for its defaults and holds no job back. Agents and
terminals use the molq client, plugins the same through `@tack/compute`.

**Nothing piles up.** What Tack leaves on disk is in the project's `.tack/`, in
`/tmp` or in `$TACK_HOME`, and every kind of it has a limit in age or number that
`tack-tidy` keeps ([Usage](usage.md#disk)).

**Commits bear the machine's name.** Whoever commits, the main agent, a
subagent, a spur worker or Tack itself, does it under the `user.name` and
`user.email` git is configured with for that repository. Every program Tack
starts finds a `git` of Tack's first on its `PATH`: a name brought along by the
call (`-c user.name=…`, `GIT_AUTHOR_NAME`) does not count, `--author` and writing
a name into git's configuration are refused, and where none is set nothing is
committed: the agent stops and asks for it, and a spur run does not start. You
set it in a terminal of your own, `git config --global user.name "…"` and
`git config --global user.email "…"`. Only repositories in the temporary
directory without a remote elsewhere, which tests make, are left alone. An agent
that calls the real git by its full path goes around this; its instructions
forbid that.

**Every task belongs to a session.** A compute job, a spur run, a
rein task, a taskforge item or a research execution is a background job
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
a patch like any other (`- id: tack-rein` / `config: { bot: { enabled: true,
resumeOnStart: true } }`). It is off by default, except for spur runs, which cost hours when
they stop unseen.
- On: what was running or queued when `tack web` stopped carries on when it
  starts again: rein tasks, taskforge batches, spur runs.
- Off: that work is left stopped (a rein task blocked, a batch stopped,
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

**Plugin views use the recorded state.** Research places documents and runs
on a layered canvas. Spur groups items by wave and Rein groups
tasks by repository. Compute shows the selected job. Taskforge displays the
batch item's workflow, knowledge and assets. The workflow draws a tree of
recorded links. Select a node to reveal its other connections or use
**Show links** to see them all.

Select an item or press Enter to inspect it. Escape closes the inspector.
The canvas supports dragging, wheel zoom and zoom to fit.
`scripts/plugin-viewers/build.mjs` bundles the canvas, controls and session
integration into each client. DSH supplies React and the shell theme.

**Plugins share code, not processes.** `@tack/devkit` holds what the
development plugins share: the client for `tack web` and opening sessions.
Each plugin declares its own tools, its `tack` command, its HTTP route
under `/api/`, and the right-sidebar tab named after its job kind.
