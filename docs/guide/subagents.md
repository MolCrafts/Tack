# Subagents and the main harness

Claude Code is DeepSeek Harness's own plugin,
`@deepseek-ai/dsh-subagent-claude-code`, pinned to the same runtime version as
the rest of DSH. Codex is Tack's `@tack/codex`: a provider that speaks the
official `codex app-server` protocol to the current Codex release it depends
on, behind DSH's own subagent tool. It replaces
`@deepseek-ai/dsh-subagent-codex`, which pins an old Codex client that current
ChatGPT-account models refuse and reports failures only as categories.
`@tack/codex` passes Codex's own error message, error code and model through,
and supports an output schema. Tack puts both on every profile and loads each
package's own `cordis.patch.yml`; existing profiles move from the DSH plugin
to `@tack/codex` when they next load.

A second row of `@tack/codex`, with a `providerName` and `instructions` of its
own, is a specialist: the same engine that is told who it is before every task.
[Rein](rein.md), the read-only reviewer, is one (provider `rein`, tool
`subagent_rein`).

The plugins register `subagent_claude_code` (provider `claude-code`) and
`subagent_codex` (provider `codex`). A call starts the child and returns its
id; the runtime delivers the result back to the parent. Tack's
`@tack/subagents` layer, on every profile after the providers, sets two
things. Claude Code runs in `auto` mode: the provider's own default, `dontAsk`,
denies every permission prompt, so a child could neither write a file nor run
a command; `auto` hands each request to Claude Code's permission classifier,
and the child's own user and project settings (hooks included) still apply.
And while an agent has a subagent or a background job running, a `sleep` in
DSH's own shell tool is refused with the way to wait: end the turn (the
completion notice opens the next one, and a headless run stays up until its
children finish) or `job_output` with `wait: true`. An agent that runs on Codex
or Claude Code uses that engine's shell, which this rule does not reach. The `supervise`
profile cannot change files itself: DSH's command and edit tools are off, and
its engine is bound to `read-only` (Codex may still run commands that only read;
Claude Code has no shell there). It hands work to one of those tools, whose
subagents keep their own access.

```sh
tack run --profile supervise "npm test fails; get it passing"
```

A research session (`tack web --profile research`) uses the same subagent
tools for its workers, plus the in-process `subagent`.

**The main harness.** The agent you talk to runs on Codex or Claude Code, not
on DSH's model router (`@tack/main`, the seam wise-runtime uses): the routes
`codex/<model>` and `claude-code/<model>` (`default` is the engine's own
default) are LLM routes whose every step is one native turn of a Codex thread
or a Claude Code session bound to the DSH session. The engine's own tools
(shell, file edits, search, plan) run natively and show in the conversation as
reasoning; DSH's other tools (`ask_user_question`, `schedule_*`, `job_*`,
`molab_*`, `workflow_*`, `subagent_*`, MCP connectors) reach it over a
per-session MCP bridge and run under DSH's policy. The binding is kept in
`$TACK_HOME/tack-main/sessions.json`, so a session resumes the same native
session after a restart; switching the engine in the model picker starts a new
one with the conversation so far, and switching the model keeps it. When DSH
disposes of a session's agent, as it does once an in-process subagent has
finished, its engine process stops; another step resumes it. The
default is `codex/default` in every profile (`tack model use` changes it; the
web model picker changes one session). DeepSeek's routes are off.

What the engine's own tools may change is the narrower of two settings:
`permissions` on the `tack-main` row, and the session's permission preset in DSH
(the web picker, `permissionPreset` over attach), which takes effect at the next
step. DSH's bridged tools work at every level, under DSH's policy.

| Level | Codex | Claude Code |
|---|---|---|
| `read-only` | its sandbox refuses every write | no shell and no edit tools |
| `workspace-write` | its sandbox: writes in the workspace and temporary directories, no network | shell in Claude Code's sandbox, edits refused outside the workspace and temporary directories; network allowed |
| `full` | no sandbox | no sandbox |

Where Codex's own `config.toml` says `sandbox_mode = "danger-full-access"` (and
no `approval_policy` other than `never`), Tack works without a sandbox too: new
sessions start at DSH's preset `danger-full-access`, the row stands at `full`, and
Spur's reading steps go without one. `DSH_PERMISSION_MODE` in Tack's environment
says otherwise for Tack alone, `permissions` for the main agent, the preset picker
for one session; a session made before keeps the preset it has.

Else, without `permissions`, the row stands at `workspace-write`. A machine that refuses
Codex's sandbox (a container without user namespaces) runs at `full` instead, and
the log says so; when the check itself fails, it stays at `workspace-write` and
the log gives the reason. Claude Code needs its own sandbox for
`workspace-write` (on Linux `bubblewrap` and `socat`); without it the turn fails
with that reason.

A binding not used for 60 days is dropped, and its session goes on in a new
native one with the conversation so far. The routes take text only: DSH replaces
an image with a note.

**Which model runs where.** The in-process `subagent` runs on the session's
own route, so it is another native session of the same engine. `subagent_codex`
runs on the Codex login of this machine, with the model its row fixes, and
`subagent_claude_code` on Claude Code's own login and settings, with the model
its row fixes; set either in the profile's `cordis.patch.yml`:

```yaml
- id: subagent-codex
  config:
    model: gpt-6.2-astra
- id: subagent-claude-code
  config:
    model: claude-fable-5-2
```

**Checking a combination.** `tack check` asks each of them for a one-word
reply the way it really runs: `main` through the profile's default route (the
main harness), Codex
through the same package-local Codex and app-server protocol (it also lists the
models this login is offered), Claude Code through the SDK's pinned build with
the credentials DSH would pass. With no argument it checks the profile's
(default `web`) model and every mounted subagent provider with its configured
model; it exits 1 when any check fails.

```sh
tack check                                              # the web profile as configured
tack check codex/gpt-6.3-astra claude-code/claude-fable-5-2
tack check main --profile research                      # the agent of that profile
tack check --json
```
