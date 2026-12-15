# Attach to a running `tack web`

`tack run` answers a task in a local runtime and exits. `tack run --attach`
runs the same task on a running `tack web` instead, on the Sessions the browser
shows: it can pick the mode, permission preset and model, and start in plan
mode, and a plan review, question or tool approval waits for an answer from
the caller (`tack agent answer`) or the browser. `tack agent` follows and
steers those Sessions. Both talk to `@tack/attach`, a built-in DSH plugin on
the `web` and `research` profiles that serves nine owner-only Remote methods in
the `attach` namespace (`agentCatalog`, `startAgentTask`, `readAgentSession`,
`waitAgentSession`, `sendAgentMessage`, `setAgentPlanMode`,
`routeAgentInteractions`, `answerAgentInteraction`, `stopAgentSession`) over
the Gateway's unary HTTP carrier; the browser and other plugins call them like
any DSH Remote.

The plugin uses only DSH's own services (Session commands, the Session query,
workspaces, agent presets, and the question and approval waterfalls), so any
DSH distribution that mounts the web host can load it: add the `@tack/attach`
bundle to a profile, or insert its row (`{ id: attach, name: '@tack/attach' }`),
and the same client works there.

```sh
tack web --no-open                       # prints a launch link with a token
tack agent login '<launch link>'         # once per tack web process
tack agent catalog                       # workspaces, modes, permission presets, models
tack run --attach "add tests for the parser"          # prints the answer, like a local run
tack run --attach --plan --mode standard --permission workspace-write \
  "add tests for the parser"                          # stops at the plan review (exit 3)
tack agent answer <session> <interaction> --option Approve
tack agent answer <session> <interaction> --custom "also cover empty input"   # keep planning
tack agent wait <session> --after <cursor> --timeout 120
tack run --attach --session-id <session> "now update the docs"   # continue a Session
tack agent stop <session>
```

`tack run --attach` works in the current directory (registered as a workspace
when needed) unless `--workspace` names one, and waits until the turn ends
(exit 0, the answer on stdout) or needs an answer (exit 3: a plan goes to
stdout, and the interactions with the `tack agent answer` commands for them to
stderr); `--wait <seconds>` bounds the wait (exit 3 while still running).
`--json` prints the receipt and Session state instead. `--profile` and
`--patch` apply only to a local run; the attach options (`--workspace`,
`--mode`, `--plan`, `--permission`, `--title`, `--route`, `--wait`, `--url`)
need `--attach`. `tack agent` prints JSON.

A task runs DSH's own Session commands: create it in the workspace with the
chosen mode (agent preset), apply the model and permission preset, enter plan
mode when asked, and queue the prompt. `status` and `wait` return the
Session's state (`running`, `waiting` or `idle`), its pending interactions, and
a condensed log (user and assistant text, thinking, tool calls and results,
plan mode switches, turn ends) after a cursor.

Questions, plan reviews and tool approvals of a task started here wait for
`tack agent answer`: a plan review has `intent: "plan-review"`, the full plan
in `questions[0].detail`, and the options `Approve` and `Keep planning`
(`--custom` keeps planning with feedback); an approval takes `--allow` or
`--reject`, once. `tack agent route <session> browser` hands what is held, and
everything after it, to the browser; `route <session> agent` takes over only
interactions raised afterwards. Every other Session keeps the browser as its
answerer. Routes live in the `tack web` process and fall back to the browser
when it restarts.

`startAgentTask` takes an optional caller-minted `sessionId`
(`session-<uuid>`) and `requestId` (a UUID); resending the same request
returns the original receipt instead of starting a second task. The login is
the web app's owner cookie, kept in `<TACK_HOME>/agent-auth.json` (mode 600);
`--url` or `TACK_WEB_URL` selects another `tack web`.
