# Drive Tack from another agent

The browser is one client of `tack web`. Another agent or harness can drive
it too, through any of three routes:

- **MCP:** `tack mcp serve`, for Claude Code, Codex or any MCP client.
- **Command line:** `tack agent` and `tack run --attach`, which print JSON
  and exit with fixed codes.
- **Remote:** the `attach.*` Remote methods, which the other two call.

All three reach the same Sessions, jobs and tools that the browser shows.

## Connect

A `tack web` writes an instance file to
`$TACK_HOME/web/instances/<pid>.json`. The file is owner-only (mode 600)
because it holds the launch link. Local clients log in with it, so nothing
has to be pasted. To reach another `tack web`, pass `--url` or set
`TACK_WEB_URL`, after logging in once with
`tack agent login '<launch link>'`. Logins are kept in
`<TACK_HOME>/agent-auth.json` (mode 600).

## MCP

```sh
claude mcp add tack -- tack mcp serve      # or any MCP client's stdio config
```

The server exposes one tool per Remote method:

| Tool | What it does |
|---|---|
| `tack_describe` | every method, its request schema and the error codes |
| `tack_catalog` | workspaces, modes, permission presets, models |
| `tack_sessions` | Sessions, newest first; filter by workspace, title, `waiting`/`live` |
| `tack_start` | start a task, optionally in plan mode; the workspace defaults to the server's directory |
| `tack_read`, `tack_wait` | status, held interactions and condensed log after a cursor; `tack_wait` long-polls up to 60 s |
| `tack_send`, `tack_stop` | follow up or steer; stop the turn |
| `tack_plan_mode`, `tack_route`, `tack_answer` | plan mode; who answers (agent or browser); answer a plan review, question or approval |
| `tack_jobs` | the background jobs a Session owns (shell, compute, autodev, research, …) |
| `tack_tools`, `tack_invoke` | the tools a Session's agent sees, and running one directly as that agent |
| `lab_plan_list`, `lab_plan_read`, `lab_plan_create`, `lab_plan_append` | molab Plans (below) |

A failed call comes back as a tool result with `isError` and
`{"error": {"code", "message", "exit"}}`, where `exit` is the exit code that
`tack agent` would use.

## Command line

```sh
tack agent schema                         # methods, request schemas, error codes
tack agent catalog
tack agent sessions --waiting             # --workspace, --query, --live, --subagents, --limit, --offset
tack run --attach "add tests for the parser"          # prints the answer, like a local run
tack run --attach --plan --mode standard --permission workspace-write \
  "add tests for the parser"                          # stops at the plan review (exit 3)
tack agent answer <session> <interaction> --option Approve
tack agent answer <session> <interaction> --custom "also cover empty input"   # keep planning
tack agent wait <session> --after <cursor> --timeout 120
tack run --attach --session-id <session> "now update the docs"   # continue a Session
tack agent jobs <session>
tack agent tools <session>
tack agent invoke <session> compute_status '{}'       # `-` reads the JSON arguments from stdin
tack agent stop <session>
```

`tack agent` prints JSON. A failure prints `{"error": {"code", "message",
…}}`. Every command uses the same exit codes:

| Code | Meaning |
|---|---|
| 0 | done |
| 1 | any other failure |
| 2 | bad request: the message names the field |
| 3 | waiting for an answer, or still running at `--wait` |
| 4 | not found: Session, workspace, interaction or tool |
| 5 | no `tack web`, not logged in, or the method is not served |
| 6 | conflict: the Session holds other input, or a Plan changed (below) |

`tack run --attach` works in the current directory unless `--workspace` names
another. It registers the directory as a workspace if needed. It waits until
the turn ends (exit 0, with the answer on stdout) or needs an answer (exit 3,
with the plan on stdout and the `tack agent answer` commands on stderr).
`--wait <seconds>` bounds the wait, and `--json` prints the receipt and the
Session state. `--profile` and `--patch` apply only to a local run.

## Remote methods

`@tack/attach` is a DSH plugin on the `web` and `research` profiles. It
serves owner-only methods in the `attach` namespace over the Gateway's unary
HTTP carrier (`POST /api/attach/<method>`):

- `describeAgentApi`
- `agentCatalog`
- `listAgentSessions`
- `startAgentTask`
- `readAgentSession`
- `waitAgentSession`
- `sendAgentMessage`
- `setAgentPlanMode`
- `routeAgentInteractions`
- `answerAgentInteraction`
- `stopAgentSession`
- `readAgentJobs`
- `listAgentTools`
- `invokeAgentTool`

`describeAgentApi` returns each method with the JSON Schema of its single
`request` argument, and the error codes (`attach/not-found`,
`attach/conflict`, `attach/unavailable`, `gateway/bad-request`, …).

The plugin uses only DSH's own services: Session commands, the Session
query, workspaces, jobs, tools, agent presets, and the question and approval
waterfalls. Any DSH distribution that mounts the web host can load it.

A task runs on DSH's own Session commands. Tack creates the Session in the
workspace with the chosen mode, applies the model and permission preset,
enters plan mode when asked, and queues the prompt. `startAgentTask` takes
an optional caller-minted `sessionId` (`session-<uuid>`) and `requestId` (a
UUID). Resending the same request returns the original receipt instead of
starting a second task.

Questions, plan reviews and tool approvals from a task started here wait for
the caller. A plan review has `intent: "plan-review"`, the full plan in
`questions[0].detail`, and the options `Approve` and `Keep planning`; a
custom answer keeps planning with that feedback. An approval takes `allow`
or `reject`, once.

`routeAgentInteractions` decides who answers:

- `browser` hands over what is already held, and everything after it.
- `agent` takes over only interactions raised after the call.

Every other Session keeps the browser as its answerer. Routes live in the
`tack web` process and fall back to the browser when it restarts.

`invokeAgentTool` runs one of the Session's tools as its agent. The call
goes through the same policy, guards and approvals as a model call, so an
approval it raises is held like any other. The conversation does not record
the call. What the tool records itself, such as a job, a molab record or a
Plan segment, is kept.

## Plans

A molab Plan states the question, the scope and the constraints of the
work. `@tack/lab` is its only writer:

- A Plan is created once (`lab_plan_create`).
- After that it grows by appended segments (`lab_plan_append`). Earlier
  text is never rewritten.
- Each segment records when it was written, by whom, and in which Session.
- A writer passes the revision it read as `base`. If the Plan changed since,
  the append is refused with exit code 6 / `lab/conflict`, and the error
  includes the current Plan.

The same four operations are available as agent tools, as `tack lab plan`
(no `tack web` needed), as MCP tools, and through `tack agent invoke`. See
[Research](research.md#plans) for the details.
