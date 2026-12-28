# @tack/main

Tack's main harness: the session's agent runs on **Codex** or **Claude Code**
instead of DSH's model router.

- Two LLM routes, `codex` and `claude-code` (`ctx.llm.registerAdapter`); the
  model `default` is the engine's own default, other ids are passed through
  (Codex lists its login's models from `model/list`).
- One DSH step = one native turn of the Codex thread / Claude Code session
  bound to the DSH session. The engine's tools run natively and stream as
  reasoning; its final message is the step's text. No tool calls go back to
  DSH's loop.
- DSH's tools, minus the ones the engines own (`bash`, file and search tools,
  `todo_write`, …), are served over a per-session MCP bridge and executed by
  DSH's tool runtime as the session's agent.
- Bindings: `<stateDir>/sessions.json`, shared by every Tack process and
  written under a lock; one not used for 60 days is dropped. After a restart a
  step resumes the native session, and is sent what that session was not told
  yet. Switching engine starts a new one seeded with the conversation; a changed
  model, effort, access level or system prompt resumes the same one, which is
  told the new instructions.
- Access: the narrower of `permissions` on the row and the DSH session's sandbox
  mode (its permission preset). `read-only`: Codex's sandbox refuses writes,
  Claude Code has no shell or edit tool. `workspace-write`: shell commands run in
  the engine's OS sandbox, and file tools write only the workspace and the
  temporary directories. The row's default is `workspace-write`, or `full` with a
  warning on a machine that refuses Codex's sandbox. Claude Code does not start
  at `workspace-write` where its own sandbox cannot run. DSH's bridged tools
  work at every level.
- Images: the routes take text only, so DSH replaces an image with a note.

The patch disables DeepSeek's routes and sets `agent-default-model` to
`codex/default`. Check with `tack check main`.
