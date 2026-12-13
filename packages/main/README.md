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
- Bindings: `<stateDir>/sessions.json`; after a restart a step resumes the
  native session. Switching engine starts a new one seeded with the
  conversation; switching model resumes the same one.
- Sandbox: `permissions` on the row, default `workspace-write` when Codex's
  sandbox starts here, else `full` with a warning.

The patch disables DeepSeek's routes and sets `agent-default-model` to
`codex/default`. Check with `tack check main`.
