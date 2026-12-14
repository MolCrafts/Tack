# Tack

Tack is a thin command line over
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The agent
loop, tools, sessions, web shell, and plugins are DeepSeek Harness's, pinned to
one exact version. Tack adds its own home, default model, profiles, browser
brand, and a small set of Molab research tools.
Pieces of that runtime get replaced with Tack's own only after they have been
used as published.

## How Tack works

Tack's plugins are built on a few rules. Each section below shows how one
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

## Install (from source)

Requires Node 22.12 or newer and git.

```sh
git clone https://github.com/MolCrafts/Tack && cd Tack
npm run setup            # npm ci, build, link `tack` onto your PATH, run `tack doctor`
```

If linking needs permissions you don't have, set a user prefix first
(`npm config set prefix ~/.local`) or run `node packages/tack/lib/bin.js` directly.

## First test

The agent runs on Codex or Claude Code, on this machine's own logins
(`codex login`, `claude auth login`); no API key is needed:

```sh
tack check main          # the default: codex/default answers
tack run "list the files in this directory"
tack web                 # Tack's browser UI over DSH, on Tack's home
tack model use claude-code/claude-fable-5-2   # or run the agent on Claude Code
```

## Usage

```sh
tack                     # help
tack run "task"          # answer one task and exit (`-` reads stdin)
tack web                 # serve Tack's DSH-based UI (`--port`, `--no-open` are DSH flags)
tack version             # Tack and runtime versions
tack doctor              # runtime, home, and profile state
tack doctor --dump-config
tack doctor --tools      # tools registered in a profile
tack check               # does each agent (model, subagents) answer?
tack run --attach "task" # run it on a running `tack web` instead (see Attach)
tack agent <action>      # follow, answer and steer those sessions

tack model                               # default model of each profile
tack model list [--provider <id>]        # providers and their models
tack model use <provider>/<model>        # switch the default (every profile)
tack provider add anthropic --api-key-env ANTHROPIC_API_KEY
tack provider add gw --api openai-completions --base-url https://gw/v1 --model m
printf %s "$KEY" | tack auth set ANTHROPIC_API_KEY
tack run --model openai/gpt-5 "task"     # another model for one run

tack plugin add <package|tarball|path>   # install into the default profile
tack plugin list | enable | disable | remove
tack plugin add <package> --profile supervise  # plugins for delegated execution

tack compute register --definition lavas.json      # once; see Compute
tack compute submit --label smoke --gpus 1 -- nvidia-smi -L
tack autodev run --args-file args.json --follow   # a tack web session; see Autodev
tack superagent status                           # see Superagent
```

Tack flags (`--profile`, `--patch`, `--model` for `run`) come first; the first
unrecognised token starts the app's own arguments, which are forwarded
verbatim (`tack run --help`, `tack web --port 0 --no-open`).

## Plugins

A Tack plugin is an npm package that declares a bundle layer and, optionally,
the Tack versions it supports:

```json
{
  "keywords": ["tack-plugin"],
  "tack": { "compat": ">=0.2.0 <1.0.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`tack plugin add|remove|enable|disable|list` manages them.

A plugin can also add commands to the CLI. Each declared command becomes
`tack <name>` while the plugin is installed in any profile (Tack's own
packages declare theirs the same way: `tack taskforge` comes from
`@tack/taskforge`):

```json
"tack": {
  "commands": { "echo": { "description": "print the words given", "module": "./command.js" } }
}
```

The module exports `run(argv, context)` and returns an exit code. Tack calls
it in its own process with everything after the name, including `--help`;
`context` holds `home` (the Tack home), `tackVersion`, `command`, and
`out`/`err` writers. Tack finds commands by reading manifests only, so
listing or parsing them boots nothing. A name must be lowercase words joined
by hyphens. A command that takes a Tack command's name (`run`, `web`,
`plugin`, ...), or that two plugins both declare, is not available;
`tack plugin add` and `tack plugin list` report this.

`examples/plugin-echo` is a complete plugin with one tool and one command.
Tack bundles its own package manager for plugin installs; nothing else needs
to be on `PATH`.

## MCP servers

Every profile connects to the MCP servers in `$TACK_HOME/mcp.json`; their
tools reach the agent as `mcp__<server>__<tool>`. `@tack/mcp` runs each one
through DSH's own MCP client (`@deepseek-ai/dsh-mcp-client`), which handles
the connection, reconnects and tool-list changes. A command runs over stdio; a
URL is a streamable HTTP endpoint.

```bash
tack mcp add github --env-credential GITHUB_PERSONAL_ACCESS_TOKEN=GITHUB_TOKEN \
  -- npx -y @modelcontextprotocol/server-github
printf %s "$TOKEN" | tack auth set GITHUB_TOKEN
tack mcp add docs --url https://example.org/mcp --bearer-file ~/.keys/docs
tack mcp list                 # servers and whether their keys are available
tack mcp disable docs         # keep it, connect nothing; `enable` / `remove`
```

Keys are references, never values in the file: `--env-credential` /
`--header-credential` / `--bearer-credential` read Tack's credential store
(`tack auth set`), `--env-file` / `--header-file` / `--bearer-file` read a key
file (absolute or `~/`). Plain `--env` / `--header` values are for non-secrets.
Keys are read when a host boots, so restart a running `tack web` after a change.
A server whose key is missing is skipped with a warning; a server that cannot
connect does not hold up the others. `tack doctor --tools` lists the tools a
profile gets, MCP tools included.

## Subagents (Claude Code and Codex)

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

The plugins register `subagent_claude_code` (provider `claude-code`) and
`subagent_codex` (provider `codex`). A call starts the child and returns its
id; the runtime delivers the result back to the parent. Tack's
`@tack/subagents` layer, on every profile after the providers, sets two
things. Claude Code runs in `auto` mode: the provider's own default, `dontAsk`,
denies every permission prompt, so a child could neither write a file nor run
a command; `auto` hands each request to Claude Code's permission classifier,
and the child's own user and project settings (hooks included) still apply.
And while an agent has a subagent or a background job running, a shell
`sleep` is refused with the way to wait: end the turn (the completion notice
opens the next one, and a headless run stays up until its children finish) or
`job_output` with `wait: true`. The `supervise`
profile cannot edit files or run commands itself, and it hands that work to
one of those tools.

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
one with the conversation so far, and switching the model keeps it. The
default is `codex/default` in every profile (`tack model use` changes it; the
web model picker changes one session). Codex runs in its `workspace-write`
sandbox, or without one where the sandbox cannot start (a container without
user namespaces; the log says so); set `permissions` on the `tack-main` row to
choose. DeepSeek's routes are off.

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

## Compute

Tack has one route to compute, `@tack/compute` (in the `web` and `research`
profiles): molq submits every job to one registered cluster (Lavas), and one
ledger in `tack web` records it. Every job belongs to a session.

Opening a session opens its Tack tasks: every Tack plugin task is a
background job its session owns, the `tackTasks` session projection
(@tack/ui) lists them from the session's own log, and the browser opens the
matching right-sidebar tab (Compute, Autodev) when the session comes on
screen. Those tabs, the Autodev panel and the `tack` commands all read the
same backend in `tack web`; the autodev board is kept in
`$TACK_HOME/autodev/board.json` across restarts.

```bash
tack compute register --definition ~/.tack/molq/lavas-cluster.json --molq <path to molq>
```

registers the cluster once in molq's global registry
(`~/.molcrafts/molq/registry.db`; every session and process sees it). It
updates the cluster instead when it already exists, and makes it Tack's
cluster in `$TACK_HOME/compute.json`. That file is the only compute
configuration: `molq`, `cluster`, `defaultImage`, `runRoot` (run directories,
under the cluster's shared roots), `env` / `envFiles` (scheduler keys for
molq), `pollMs`.

- **Agents** call `compute_submit` (argv, image, read-only mounts, GPUs, CPUs,
  memory, time limit, or a full molq spec), `compute_status`,
  `compute_cancel` and `compute_logs`. The job belongs to the calling session
  and appears in its Jobs control as a background job: `job_wait` waits for
  it, `job_output` follows it, and the session is told when it ends.
- **Terminals and shell-only workers** run `tack compute submit --label … [--gpus
  N --mount src:dst …] -- <argv>`, `list`, `status`, `wait`, `logs`, `cancel`
  against the same ledger (starting `tack web` when none answers);
  `delete <job…>` or `delete --session <id>` removes finished jobs from it
  (their staged results stay; the Compute tab's Delete does the same). A job
  belongs to `--session`, else `$TACK_SESSION_ID` (Tack sets it for Codex
  workers), else a new session titled `Compute: <label>` in the current
  directory.
- The ledger (DSH storage domain `compute`) survives restarts: unfinished jobs
  are polled again and carried in their sessions again. Output is staged back
  to `<run root>/<job>/.molq/jobs/<run>/` (`stdout`, `stderr`, and whatever the
  job wrote there). `tack compute logs` reads it when the cluster serves no
  live logs.

## Autodev

`@tack/autodev`, on every profile except `supervise`, runs **autodev**:
Tack's autonomous development loop, a script on DeepSeek Harness's own
workflow engine (`dsh-workflow-ptc`; the model can still write ad-hoc
scripts with DSH's `workflow` tool). Every `agent()` in it runs on the run's
provider: `codex` by default (`provider` in the `tack-autodev` row config),
or `claude-code`, `spawn`, … for one run.

Every run belongs to a session, wherever it starts:

- **From a terminal:** `tack autodev run --args-file args.json --title "…" [--follow]`
  sends the run to `tack web`, which opens a new session titled after it in
  the current directory (`--workspace <dir>` for another, `--session <id>` to
  join one). If no `tack web` answers, the command starts one in the
  background (`$TACK_HOME/web/web.log`) and logs in with its launch link, as
  `tack agent login` would; `--no-start` refuses instead. `tack autodev status
  <run> [--follow]` and `tack autodev cancel <run>` follow and stop it.
- **From a conversation:** the tool `autodev_run {args, provider}`. Under
  `tack web` the run is a background job of the calling session
  (`job_output`, `job_kill`; the session is told when it finishes); under
  `tack run` the tool waits for it, because a headless run ends with its turn.
- **From the browser:** the sidebar's **Autodev** panel starts a run in the
  open conversation with JSON `args` and a worker provider.

The Autodev panel follows every run in this Tack: phase progress, each agent
with its outcome and time, the narration, the return value or error, and
**Cancel run**. The run's session shows the same run as DSH's workflow node,
and receives the return value. The panel's board lives in memory; a
restarted Tack shows new runs only there.

Each run is also written to the session's workspace in molab's format (the
molab workspace enclosing the working directory, else the DSH workspace
containing it), so it outlives the process and molab's workbench shows it:
`projects/autodev/experiments/autodev/runs/…/executions/eNN/` with its
status, one journal task per phase and per `agent()` call, the log lines in
`run.log` and the return value in `out/result.json`.

**`autodev`** develops a code base against a reference implementation
without supervision, wave by wave:

1. **Bootstrap**: the target branch, the ledger, and the backends. For each of
   `backends` (default cpu, cuda, hip, metal, sycl) it checks the toolchain and
   where a device is, inside one smoke job on the molq cluster: there
   (`remote`) or nowhere (`build-only`). Nothing is built, tested, timed or
   probed on this host, CPU included, unless `compute.local` is `true`: then a
   backend with a device here runs here (`local`).
2. **Census**: capability gaps (the oracle can, this code cannot), backend
   gaps (works on CPU, missing on a usable backend) and performance gaps,
   ranked; it takes up to `staff` independent items.
3. **Research** (read-only): the oracle's algorithm from its source, with
   citations, its cost, what makes it fast, and a kernel design per backend.
   The oracle fixes the observable and tolerance, not the method: when a
   better algorithm exists or the oracle has none, the worker designs its own
   and documents the derivation.
4. **Implement**: the CPU path in the item's own worktree, with unit tests and
   an offline oracle pin.
5. **Port**: each further backend behind the same interface, with a test
   against the CPU path.
6. **Verify**: CPU against the pin, every other backend against CPU and the
   pin, and timings per backend and for the oracle.
7. **Optimize**: profile, make one change per round, and keep it only if
   accuracy holds and it gains `min_round_gain` (default 1.03×). Otherwise it
   is reverted.
8. **Simplify**: shrink the diff and rerun the same commands.
9. **Deliver**: merge `--no-ff` into the target branch, or, with
   `"deliver": "pr"`, push the branch and open a PR.
10. **Cleanup**, every wave: worktrees, merged branches, build directories,
    profiler output, and molq run directories and jobs.
11. **Ledger**: done, blocked and pending, with the numbers. The next run reads
    it.

**Compute runs on Lavas.** Every backend is built, tested and timed as Tack
compute jobs (below), CPU included: workers write a run script and submit it
with `tack compute submit … -- bash /job/run.sh`, mounting the worktree and the
run directory read-only and asking for GPUs. The job is recorded in the run's
session (`$TACK_SESSION_ID`), shows there as a background job, and stages its
output back to `<run directory>/.molq/jobs/<run>/`. A request key makes a
resubmission after a crash find the same job. Workers never call molq
directly and hold no credential. CPU numbers compared with a remote GPU come
from the same job.

**Gates.** Correct is not enough: a capability item is delivered only if
every backend that ran is fast enough against the oracle on the same
benchmark, threads and input, timed on the final, simplified branch.
`min_oracle_speedup` sets how much faster (t_oracle / t_backend): one number
for every backend, or one per backend, since CPU and GPU paths differ, e.g.
`{"cpu": 1.2, "cuda": 3, "default": 1.2}`. The default is 1.2× for each. Speed never fails a step (Implement, Port, Verify, Simplify): an item that builds,
passes and holds accuracy goes on to Verify and Optimize. Below the target, or
while a GPU path loses to the CPU path, Optimize keeps going past
`optimize_rounds`, up to `max_optimize_rounds` (default 8), and stops after
three rounds without a kept gain. Performance work must beat the target branch
by `min_speedup` (default 1.05×). A GPU path that ran must not be slower than the CPU path
(`gpu_min_speedup`, default 2.0: at least 2× faster than CPU). A GPU path may
use its own algorithm designed for the device, but its results must match the
CPU path within tolerance; the CPU path is the reference. Every backend that ran must pass its tests
and stay within tolerance. A backend that could not run anywhere is reported
`build-only` and stays pending in the ledger.

**Unfinished work keeps iterating.** An item that missed a gate but left a
kept branch (too slow, a backend off, a failed port or verify) is not blocked:
the next wave continues it on that branch first, reusing its research, telling
the worker where the last attempt stopped, and the census fills only the
remaining slots. The ledger lists it under `## in_progress`. After
`max_item_attempts` attempts (default 4) it is blocked. Only items with no
branch (research blocked or failed) are blocked at once. The next run's census
returns `## in_progress` entries first (`continue_branch`), so unfinished work
carries across runs too.

**Stopping.** The run stops when no gaps remain, the census stalls,
`max_fail_waves` waves in a row neither land nor carry anything forward, or the
agent budget runs out. Items still unfinished at the end are returned as
`unfinished`.

```json
{
  "target": "Atomiverse",
  "goal": "Gaussian HF and post-HF parity with PySCF, at PySCF's speed, on CPU and CUDA",
  "oracle": "PySCF at /path/to/pyscf, pins from tools/pyscf_oracle",
  "gap_sources": "docs/roadmap/hartree-fock.md, docs/roadmap/post-hf.md",
  "backends": ["cpu", "cuda"],
  "build": "cmake --build build --target <touched targets>",
  "backend_commands": { "cuda": "cmake -B build-cuda -DATOMIVERSE_CUDA=ON && cmake --build build-cuda --target <touched>" },
  "test": "ctest -R '^(<changed tests>|<domain>/<case>)$'",
  "forbidden_commands": ["ctest -L regression", "--gtest_filter=*"],
  "compute": { "gpus": 1 },
  "target_branch": "dev",
  "staff": 2,
  "max_waves": 3
}
```

Other arguments:

- `mode`: `capability`, `perf` or `both`.
- `law`: rules added to every prompt. The repository's own CLAUDE.md and
  AGENTS.md are always read first.
- `optimize_rounds`: default 2; `max_optimize_rounds`: default 8 (rounds while
  below the oracle target or a GPU path is slower than CPU).
- `min_oracle_speedup`: a number, or numbers per backend; default 1.2.
- `max_item_attempts`: default 4 (waves one unfinished item may take).
- `allow_build_only`: default true.
- `compute`: `image` (default: Tack's default image), `gpus`, `cpus`,
  `memory_gib`, `time_limit_seconds`, `run_root`, `mounts`; `{"enabled": false}`
  keeps everything on this host. The cluster is Tack's (see Compute).
- `intermediates`: extra cleanup patterns.
- `deliver`, `handoff_label`, `max_agents`, `require_perf`, `ledger`,
  `branch_prefix`.

**autodev and the superagent** share the shape of the work (a worktree per
task, Codex or Claude Code workers, an exact failure report) but not its
source or its end:

| | autodev | superagent |
|---|---|---|
| Work comes from | a census against a reference | GitHub (@mention or label) |
| Gate | accuracy against the oracle and timings, per backend | CI and review |
| Delivers | a local merge, or a PR | a PR it keeps green |

They stay two plugins and connect through a PR. The code both need for
development work lives in `@tack/devkit`, a library: their terminal commands
reach `tack web` through it, and it opens the session a terminal-started run
belongs to.
`"deliver": "pr", "handoff_label": "tack"` opens a PR per landed item with the
superagent's label. The superagent then treats the labeled PR as a handoff: it
checks out the PR's own branch, makes CI pass, answers review and resolves
conflicts, without widening the scope.

## Superagent (GitHub)

`@tack/superagent` turns `tack web` into a long-running coding agent for
GitHub repositories, after OpenAI Symphony and DeepSeek's superagent
prototype. A person with write access comments `@tack <request>` on an issue
or pull request, or labels an issue `tack`. Tack then:

1. reacts 👀 and keeps a durable task;
2. runs Codex (`codex app-server`) or Claude Code (`claude -p`) in the task's
   own checkout;
3. pushes the work branch (`tack/<n>-<slug>`), opens the pull request
   (`Closes #n`), and replies with the worker's summary.

A failed CI run on that push, or review feedback, starts the next attempt on
the same worker session. A merge or close ends the task and removes the
checkout. Tack never merges.

**Switching it on.** The row is in the `web` profile and off until a
deployment patch switches it on. Everything is configured in that patch, and
secrets live in their own files, which the patch names. See
`packages/superagent/examples/enable.patch.yml`.

```yaml
- id: tack-superagent
  disabled: false
  config:
    repos: [your-org/your-repo]
    auth: token                      # or app: github.appId + github.privateKeyFile
    github:
      tokenFile: ~/.config/tack/superagent/github-token
    webhookPath: ""                  # poll only
```

```sh
tack web --patch enable.patch.yml
```

Secret files are read on every use, so you can rotate them in place. A secret
the patch does not name comes from Tack's credential store
(`tack auth set SUPERAGENT_GITHUB_TOKEN`, `…_APP_ID`, `…_PRIVATE_KEY`,
`…_WEBHOOK_SECRET`).

**Where to run it.** Run one `tack web` per set of repositories, and give
each repository to exactly one instance: two instances polling the same
repository both act on the same mention. Run it on an always-on machine that
can build the projects, with its DSH workspaces on local disk. Give it its own
user or container with no personal logins, because a worker without a
sandbox can read the whole machine.

**Where the work goes.** Each repository's mirror, task checkouts and records
go to the DSH workspace cloned from that repository (its git remote names
it), else to DSH's first workspace; nothing is configured for it. They are
written in molab's workspace format, so `molab serve` on that directory shows
every task in molab's workbench:

```
projects/superagent/
  work/<owner>__<name>/{mirror.git, <number>/}   mirror and checkouts
  experiments/<owner>-<name>/runs/number=<n>/     one run per issue or PR
    executions/eNN/                                 one attempt: status, journal, run.log
    knowledges/summary.md                           the latest summary
```

When the workspace is itself a checkout, `/index.md` and `/projects/` go into
its local `.git/info/exclude`. `stateDir` is used only when DSH has no
workspace.

- **Intake.** Polling (`pollIntervalMs`) needs no public URL. A GitHub
  webhook at `webhookPath` (HMAC with `github.webhookSecretFile`) gives lower
  latency. Both produce the same trigger ids, so they dedupe each other.
- **Credentials stay with the orchestrator.** Workers get no GitHub
  credentials: they are removed from the worker's environment, and the
  checkout's `origin` is a local mirror. Every comment Tack writes carries a
  hidden marker, so it never triggers itself, even when it posts with a
  person's token.
- **Repository policy.** A repository's `WORKFLOW.md` sets the worker, model,
  turn limit, hooks (`after_create`, `before_run`, `after_run`,
  `before_remove`), Codex sandbox and the Liquid prompt. See
  `packages/superagent/WORKFLOW.example.md`.
- **CI logs.** The worker cannot read GitHub, so before an attempt the
  orchestrator fetches the failing checks of the last push. An excerpt goes
  into the prompt, and the full Actions job logs go under the checkout's
  `.git/superagent-ci/`, so they are never committed. Slow CI is watched for
  up to 6 hours after a push.
- **Failures and recovery.** A failed attempt backs off (`10 s · 2^(n-1)`,
  capped) and is blocked after `maxAttempts`, with a comment saying why.
  GitHub outages and network errors are retried without counting against
  `maxAttempts`. A silent worker is interrupted after `stallTimeoutMs`. A
  restart re-queues interrupted work, with a note, on the same session.
- **Panel.** When the row is on, `tack web` shows a **Superagent** entry in
  the sidebar. It lists active and finished tasks with their stage (working,
  waiting for CI, ready for review, waiting for a person, retrying, blocked).
  For each task it shows the pull request, branch, last push, the worker's
  live activity, the requests it received and every attempt. From the panel
  you can pause or resume the whole agent, run a task again, cancel it, or
  queue a new one, which is the same as commenting `@tack` on the issue.
- **Steering from a conversation or a script.** The agent tools
  `superagent_status`, `superagent_control` (pause, resume, retry, cancel) and
  `superagent_enqueue`. The owner-only `GET/POST /api/superagent`, and from a
  terminal `tack superagent status [owner/repo#n]`, `enqueue owner/repo#n
  <instruction>`, `pause`, `resume`, `retry`, `cancel` (through
  `@tack/devkit`, like `tack autodev`).
  `paused: true` in the patch starts the agent paused on every start;
  otherwise a pause set from the panel survives restarts.
- **Sandbox.** Where Codex's own sandbox cannot start (bubblewrap refused
  inside a container), set `codexSandbox: danger-full-access`; the container
  is then the only boundary.

## Research (Molab)

`tack web --profile research` works on research bound to one Molab scope.
Start `molab serve` at the node the work belongs to (a project, experiment or
run); that node is the scope, and molab refuses anything above it.

```sh
molab serve ~/lab/projects/polymer --port 8000   # the bound scope
MOLAB_URL=http://localhost:8000 tack web --profile research
```

New sessions start in the **Research** preset. `@tack/research` registers
plain Molab tools and nothing else; everything around them is DeepSeek
Harness's own:

| Need | Tool | Owner |
| --- | --- | --- |
| Read what exists (projects, experiments, workflows, recent/failed/running runs, assets, knowledge), each entry with the `molab:` ref the tools take; `query` searches knowledge; `section`, `offset`, `limit` page it | `molab_context` | `@tack/research` |
| Read a document and its structured fields by path, including long specs | `molab_read_knowledge` | `@tack/research` |
| List registered compute destinations | `molab_targets` | `@tack/research` |
| Check the status of one specific attempt | `molab_execution_status` | `@tack/research` |
| Preview a workflow without executing: waves, branches, declared runs (`source: stored` inspects saved IR and historical inventory) | `molab_dry_run` | `@tack/research` |
| Create an experiment or a run | `molab_create_experiment`, `molab_create_run` | `@tack/research` |
| Start one attempt of a run (after its workflow dry-runs cleanly) | `molab_start_execution` | `@tack/research` |
| Cancel an attempt | `molab_cancel_execution` | `@tack/research` |
| Read an attempt's results, assets, evidence and logs, paged | `molab_read_outputs` | `@tack/research` |
| Write a `Goal`, `Plan`, `Roadmap`, `Todo`, `Milestone`, `Decision` or other knowledge document with its sources; the same name under the same host rewrites it in place | `molab_write_knowledge` | `@tack/research` |
| Delete a document written in error (molab's history keeps it) | `molab_delete_knowledge` | `@tack/research` |
| Ask the person a question | `ask_user_question` | DSH |
| Hand work to a worker | `subagent`, `subagent_claude_code`, `subagent_codex` | DSH, `@tack/codex` |
| Come back when compute should be done | `schedule_create` | DSH |
| Look at a chart during the session | `molplot_chart`, `molplot_serve` | `@tack/molplot` |

**From spec to evaluation.** Paste a spec or point Research at a readable
file. It saves the requirements as a Goal, surveys the workspace and
available literature, designs the Plan and records the Roadmap, Todo and
acceptance Milestones. For example, ask it to “Read spec.md, propose a
baseline and training plan, estimate GPU hours including evaluation and
retries, and ask me to confirm the budget before submitting jobs.”

**Budget and compute.** Research asks for the plan, target, budget,
concurrency and deadline together. The lead records your answer in the
Plan and maintains one Decision with status `open` until confirmed, then
`made`. Its first line is JSON. This example reserves 15 of 120 GPU-minutes
for a pilot.

```json
{"target":"cluster","unit":"GPU-minutes","limit":120,"reservations":[{"key":"pilot-1","run":"molab:experiment/E1/run/R1","amount":15}]}
```

The Research preset and research-run require `budgetPath`, `requestKey`
and an explicit registered `target` on `molab_start_execution`. The tool
checks the Decision status, target, run, unique keys and total reserved
units before dry-running the workflow and submitting through Molab.
Reuse the same key on the same run to recover a lost response. Each new
attempt needs its own reservation. Keep prior reservations in the document.

One lead owns these writes. The Decision is editable by the agent. The
tool checks the recorded amounts and relies on the agent for user consent,
resource estimates, concurrency and deadlines. Actual quotas and time
limits belong to the compute platform. The HTTP API uses target defaults.
If the requested GPU or time limit cannot be verified, Research should
pause before submission. Registration and a queued job do not establish
that resources have been allocated.

**Acceptance.** Research pilots before training and checks the checkpoint
and held-out results against previously recorded criteria. Numeric checks
use `molab knowledge evaluate` in the matching workspace with registered
output assets. Missing evidence leaves the check open. Research updates
the plan and outstanding work, then reports results against the criteria,
costs and unresolved issues. The agent drives these steps from session
instructions. To resume in a fresh session, point it at the saved Goal.

**Each execution belongs to its session.** `@tack/research-jobs` (in the
research profile) watches each successful `molab_start_execution` and keeps
the execution in a ledger in `tack web`. It carries the execution as a
`research` background job of the session that started it, and follows it in
molab until it ends. The Jobs control lists the execution, `job_wait`
follows it, the session is told when it ends, and opening the session opens
the **Research** tab. An execution that ran on the molab host (target
`local`) rather than through molq is flagged there. Research's compute
belongs on the registered cluster: register a molab target that points at
molq's `lavas` cluster and name it in `target`.

**Waiting on compute.** The Research preset mounts DSH's schedule tools: after
starting an attempt the agent schedules its own check, and the web host's
schedule service delivers it back to the same session, across restarts. Tack
polls nothing and writes no wait record.

**Records.** A knowledge document's sources are `molab:` refs (an execution is
cited as its run), URLs or DOIs, and workspace files; other knowledge document
paths become `cites` edges. A `Report` or `Finding` cites at least one
`molab:` ref, its body is Markdown molab renders (no HTML page), and nothing
links a page served from this machine: the MolPlot pages are for looking
during the session. `molplot_chart` also keeps each chart (its page and its
Vega-Lite spec) as an asset of the session's workspace,
`projects/molplot/assets/<title>`, and returns its `molab:asset/<id>`, which a
report cites.

**Notes in force.** A persona that writes `{{molab_active_notes}}` gets the
served scope's Notes whose `fields.status` is `active` (molab's default
lifecycle status): each one's name, path and body, or `none`. They are read
from molab (`GET /api/knowledge?status=active`, then each body) once, when
the session starts. A writer that wants review first proposes a Note under
another status, `proposed`; a person sets it to `active`. A persona that does
not write the variable reads nothing.

`tack run --profile research-run` mounts the same tools and persona on the
headless stack. It can submit a budgeted attempt, but has no schedule
service. It returns questions or attempt references for follow-up.
Use the web profile for scheduled checks.

`MOLAB_TOKEN` carries a bearer token when molab runs with `--auth`. The
`tack-research` row config sets `molab.url`, `molab.tokenEnv` and
`createdBy` (the author recorded on molab writes). `MOLPLOT_PYTHON` selects
the MolPlot interpreter; `doctor` checks that the viewer tools register.

## Attach to a running `tack web`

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

## Runtime updates

The runtime is pinned to one exact version, set by hand. To move to a new
release (Node 22.18 or newer runs the TypeScript scripts directly):

1. Set every `@deepseek-ai/*` pin in the runtime and plugin package manifests
   to the same exact version; the isolation test rejects ranges and mixed versions.
2. `npm install`
3. `node scripts/runtime-closure.ts diff` lists new and removed runtime
   packages; review them and record the decisions with
   `node scripts/runtime-closure.ts write` (check its output before committing).
4. `npm run lint && npm run typecheck && npm test`. The build regenerates
   `@tack/attach`'s Typert contracts with the pinned
   `@deepseek-ai/dsh-typert-generator`; a changed Remote surface shows up there.

Every runtime package Tack installs is reviewed in `packages/tack/runtime-closure.json`
(source group, class, and decision: use, compose, disable, or forbidden).
A new upstream package fails verification until it is classified. The web shell
and its plugins are used as published, with Tack's browser extensions composed
through their public slots. Experimental packages are not installed.
DeepSeek's account, telemetry, and feedback rows stay disabled. Installed
package files are not patched.

The pin is one version for every `@deepseek-ai/*` package. Use the version of
`@deepseek-ai/dsh` on the npm `latest` tag (currently `0.2.1-rc.5`). The
`latest` tag on individual packages is stale and is not the runtime version.
`0.2.2-alpha.3` is the `alpha` tag, not this pin.

## Environment

| Variable | Meaning |
| --- | --- |
| `TACK_HOME` | Tack home; profiles, sessions, and settings live here. Default `~/.tack`. |
| `DEEPSEEK_API_KEY` | Only for a DeepSeek route added back by hand; the agent runs on Codex or Claude Code logins. `tack auth set` stores keys in `$TACK_HOME`. |
| `DEEPSEEK_BASE_URL` | Optional provider base URL. |

A `.env` file in the working directory or in `$TACK_HOME` is also read.
