# Tack

[![CI](https://img.shields.io/github/actions/workflow/status/MolCrafts/Tack/test.yml?label=CI)](https://github.com/MolCrafts/Tack/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)

Tack is an agent harness: a command-line program that gives one task to a
language-model agent from the terminal, or serves the agent in a browser. It
is a thin layer over
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH),
pinned to one exact version. The agent loop, tools, sessions, web shell and
plugin system are DSH's; Tack adds its own home directory, named profiles, a
main harness that runs the session's agent on Codex or Claude Code, a Codex
subagent provider, one route to compute, and tools that bind an agent to a
[molab](https://github.com/MolCrafts/molab) workspace. Tack is written in
TypeScript, runs on Node.js, and is extended by plugins distributed as npm
packages.

A general-purpose agent can run a simulation, but the only record of the
experiment is its own session, nothing bounds the compute it starts, and a
conclusion it reports need not point at any result. Tack is built so that
agent-driven research is recorded in molab. A research session is bound to
one molab scope: the agent reads what already exists there, starts an
execution only after its workflow dry-runs cleanly and within a budget the
person confirmed, and writes goals, plans, observations and findings as molab
knowledge documents that cite the runs and files they rest on. Every task a
plugin starts, whether a compute job, a development run or a research
execution, belongs to one session, goes through one route to compute, and is
written to the session's workspace in molab's format. A research method is a
plugin over the same tools that directs a set of roles running as separate
subagents, so that a role sees only what its task names, and a reviewer can
run on a different model from the one that did the work. Tack itself is kept
small: a piece of the runtime is replaced by Tack's own only after it has
been used as published.

Tack has not reached 1.0, and the DSH release it pins is a release candidate.

## Building Tack

Tack is distributed as source. It requires Node.js 22.12 or later and git.

```sh
git clone https://github.com/MolCrafts/Tack.git
cd Tack
npm run setup
```

`npm run setup` installs the dependencies, builds the packages, links the
`tack` command onto `PATH` and runs `tack doctor`. Where linking needs
permissions that are not available, a user prefix can be set first
(`npm config set prefix ~/.local`), or the program can be run directly as
`node packages/tack/lib/bin.js`.

The checks are run with npm:

```sh
npm run lint
npm run typecheck
npm test
```

`npm test` builds the packages and runs the unit suites in parallel against
scripted local models, so no login or provider key is needed.

Tack reads these environment variables:

| Variable | Meaning |
| --- | --- |
| `TACK_HOME` | Tack's home, which holds profiles, sessions and settings; default `~/.tack` |
| `MOLAB_URL` | Address of the `molab serve` a research profile works on; default `http://localhost:8000` |
| `MOLAB_TOKEN` | Bearer token, when molab runs with `--auth` |
| `MOLAB_WEB_ROOT` | A molab web checkout whose graph viewers the build bundles into each plugin's views |
| `MOLPLOT_PYTHON` | Python interpreter that imports MolPlot |
| `TACK_REVIEW_PROVIDER`, `TACK_REVIEW_MODEL` | Provider and model for the reviewing roles of `@tack/manuscript` |
| `TACK_WEB_URL` | Address of the `tack web` that `tack run --attach`, `tack agent` and the plugin commands talk to; default the last login |
| `TACK_SESSION_ID` | The session a worker's compute jobs and runs belong to; Tack sets it for its workers |
| `DEEPSEEK_API_KEY` | Only for a DeepSeek route added back by hand; `tack auth set` stores keys in the home |

A `.env` file in the working directory or in `$TACK_HOME` is also read.

## Example

The agent runs on this machine's own Codex or Claude Code login
(`codex login`, `claude auth login`), so no API key is needed. `tack check`
asks each agent for a one-word reply the way it really runs; `tack run` then
answers one task and exits, and `tack web` serves the browser interface. Flags
that belong to Tack (`--profile`, `--patch`, `--model`) come first, and
everything after the first token Tack does not recognise is passed to the
application unchanged:

```sh
tack check main
tack run "list the files in this directory"
tack run --profile supervise "npm test fails; get it passing"
tack model use claude-code/claude-fable-5-2
tack web --port 0 --no-open
```

A research session works on the node of a molab workspace that `molab serve`
was started on, here a project, and molab refuses anything above that node:

```sh
molab serve ~/lab/projects/polymer --port 8000
MOLAB_URL=http://localhost:8000 tack web --profile research
```

Compute goes to one registered cluster, and a job started from a terminal
belongs to a session like any other:

```sh
tack compute register --definition ~/.tack/molq/lavas-cluster.json
tack compute submit --label smoke --gpus 1 -- nvidia-smi -L
```

A plugin is an npm package that declares a bundle layer, the Tack versions
it supports and, optionally, commands that become `tack <name>`:

```json
{
  "keywords": ["tack-plugin"],
  "tack": {
    "compat": ">=0.2.0 <1.0.0",
    "commands": { "echo": { "description": "print the words given", "module": "./command.js" } }
  },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

## Capabilities

- Command line
  - `tack run`: one task from an argument or from standard input
  - `tack web`: the DSH browser interface on Tack's home
  - `tack doctor`: runtime, home and profile state; the composed
    configuration (`--dump-config`); the registered tools (`--tools`)
  - `tack check`: whether the main agent and every mounted subagent provider
    answer, each the way it really runs (`--json`, exit 1 on a failure)
  - `tack model`, `tack provider`, `tack auth`: default model, provider
    routes and stored keys
  - `tack plugin`: `add`, `remove`, `enable`, `disable`, `list`
  - `tack mcp`: `add`, `list`, `enable`, `disable`, `remove`
  - `tack run --attach`: the task run on a running `tack web` instead of a
    local runtime, with a chosen mode, permission preset and model, or in
    plan mode
  - `tack agent`: `login`, `catalog`, `status`, `wait`, `send`, `answer`,
    `plan`, `route`, `stop` for the sessions of a running `tack web`, with
    JSON output
  - Plugin commands: `tack compute`, `tack autodev`, `tack superagent`,
    `tack taskforge`, each a client of the one backend in `tack web`, which
    they start when none answers
- Profiles
  - `default`: the headless stack behind `tack run`
  - `web`: the browser shell behind `tack web`
  - `supervise`: an agent that reads and answers, and hands every change to
    a subagent
  - `research`: the browser shell with the molab tools, budgeted compute,
    research jobs and scheduled checks
  - `research-run`: the molab tools on the headless stack
  - Patch overlays applied over a profile for one invocation (`--patch`)
- Models and the main harness (`@tack/main`)
  - The session's agent runs as native Codex threads or Claude Code
    sessions: routes `codex/<model>` and `claude-code/<model>`, default
    `codex/default`
  - DSH's tools (questions, schedules, jobs, molab, subagents, MCP) reach it
    over a per-session MCP bridge, under DSH's policy
  - A session resumes the same native session after a restart
  - Custom endpoints: `openai-completions`, `openai-responses`,
    `anthropic-messages`; DeepSeek's routes are off by default
  - A different model for one run (`tack run --model`)
- Subagents
  - Claude Code: `subagent_claude_code`, DSH's own plugin, run under Claude
    Code's `auto` permission mode
  - Codex: `subagent_codex`, provided by `@tack/codex` over the
    `codex app-server` protocol, with output schemas and Codex's own error
    messages
  - Waiting: a shell `sleep` is refused while a subagent or background job
    is running
- Sessions and records
  - Every plugin task is a background job owned by one DSH session, listed
    by its Jobs control and followed with `job_wait`
  - The `tackTasks` session projection opens a session's task tabs when the
    session is opened (`@tack/ui`)
  - Runs, documents and files written in molab's on-disk workspace format
    without depending on molab (`@tack/lab`)
  - Plugin panels and tabs drawn as two graphs over those records:
    Knowledge and the FlowGram of one execution
- Compute (`@tack/compute`), on the `web` and `research` profiles
  - One cluster registered in molq's global registry; every job submitted
    through molq to it and recorded in one ledger in `tack web`
  - Tools `compute_submit`, `compute_status`, `compute_cancel`,
    `compute_logs`; `tack compute submit`, `list`, `status`, `wait`, `logs`,
    `cancel`, `delete`
  - Output staged back to the run root; unfinished jobs polled again after
    a restart
- Development
  - Autodev (`@tack/autodev`), on every profile except `supervise`: develops
    a code base against a reference implementation wave by wave (census,
    research, implement, port, verify, optimize, simplify, deliver) across
    CPU and GPU backends, with accuracy and speed gates against the oracle;
    an Autodev panel and `tack autodev run|status|cancel`
  - Superagent (`@tack/superagent`): `@tack` mentions and labels on GitHub
    issues and pull requests become durable tasks run by Codex or Claude Code
    in per-task checkouts; it pushes, opens the pull request, keeps CI green
    and answers review, and never merges
  - Autodev hands a landed item to the superagent as a labeled pull request
- molab research tools (`@tack/research`)
  - Reading: `molab_context`, `molab_read_knowledge`, `molab_targets`,
    `molab_execution_status`, `molab_read_outputs`, paged
  - Preview: `molab_dry_run`
  - Declaring: `molab_create_experiment`, `molab_create_run`
  - Executing: `molab_start_execution`, which dry-runs the workflow and then
    starts the attempt against a confirmed budget Decision, a request key and
    a registered target; `molab_cancel_execution`
  - Recording: `molab_write_knowledge`, `molab_delete_knowledge`, for the
    classes `Note`, `Goal`, `Literature`, `Report`, `Finding`, `Plan`,
    `Roadmap`, `Todo`, `Milestone`, `Observation`, `Hypothesis`, `Decision`
    and `Manuscript`
  - Each started execution carried as a background job of its session until
    it ends
  - The Research tab beside the chat: the knowledge graph as one zoomable canvas, where a
    run unfolds into its journal and a document into its text
  - Notes in force: the persona variable `{{molab_active_notes}}`
- Viewers
  - MolPlot: `molplot_chart`, which also keeps each chart as an asset of the
    session's workspace, and `molplot_serve`
- Methods, installed with `tack plugin add`
  - `@tack/manuscript`, into the `research` profile: a LaTeX manuscript
    written from a project's molab record, with Literature, Figure, Author, Critic and Reviewer roles; the
    Reviewer reads only the compiled PDF
  - `@tack/taskforge`: research questions authored, blind-solved and graded
    as Harbor tasks; each batch item in its own session, compute through
    `@tack/compute`, followed in a Taskforge tab and `tack taskforge batch`
- Attach (`@tack/attach`), on the `web` and `research` profiles
  - Nine owner-only Remote methods in the `attach` namespace, served over
    the DSH Gateway's HTTP carrier
  - Plan reviews, questions and tool approvals answered by the caller, or
    routed to the browser
  - Loadable by any DSH distribution that mounts the web host
- MCP servers (`@tack/mcp`), on every profile
  - The servers in `$TACK_HOME/mcp.json`, over stdio or streamable HTTP, run
    by DSH's own MCP client; tools reach the agent as
    `mcp__<server>__<tool>`
  - Keys referenced from Tack's credential store or a key file, never stored
    in the file
- Plugins
  - Format: an npm package with the `tack-plugin` keyword, a `tack.compat`
    range, a DSH bundle patch and optional `tack <name>` commands
  - Installation by a bundled pnpm, from a registry name, a tarball or a
    path
- Runtime
  - DSH pinned to one exact version for every `@deepseek-ai/*` package
  - Every installed runtime package classified in
    `packages/tack/runtime-closure.json`
  - DeepSeek's account sign-in, telemetry and feedback switched off

## Documentation

- [`docs/guide`](docs/guide): the user guide, one page per subject
  - [How Tack works](docs/guide/design.md): the rules every plugin follows
  - [Using Tack](docs/guide/usage.md): commands, plugins, MCP servers and
    environment
  - [Subagents and the main harness](docs/guide/subagents.md)
  - [Compute](docs/guide/compute.md), [Autodev](docs/guide/autodev.md),
    [Superagent](docs/guide/superagent.md)
  - [Research (Molab)](docs/guide/research.md)
  - [Attach to a running `tack web`](docs/guide/attach.md)
  - [Runtime updates](docs/guide/runtime-updates.md)
- `tack --help`, and `tack run --help` and `tack web --help` for the options
  of the two applications; `tack <command> --help` for every other command
- [`docs/specs`](docs/specs): design specs (in Chinese)
- [`packages/autodev/workflows/autodev.js`](packages/autodev/workflows/autodev.js):
  the autodev workflow, with its arguments
- [`bundles`](bundles): the patch file of each bundle states what it composes
  and why
- [`packages/manuscript/cordis.patch.yml`](packages/manuscript/cordis.patch.yml):
  the roles and procedure of the manuscript method
- [`examples/plugin-echo`](examples/plugin-echo): a complete plugin with one
  tool and one command
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the
  runtime, its tools and its plugin conventions
- [Issue tracker](https://github.com/MolCrafts/Tack/issues)

## Directory organization

- [`packages/tack`](packages/tack): The `tack` command and the record of
  reviewed runtime packages
- [`packages/plugins`](packages/plugins): `@tack/plugins`, Tack's own runtime
  plugins: the `tack run` command line, headless start-up, waiting on jobs
  and the tool mask
- [`packages/main`](packages/main), [`packages/harness`](packages/harness):
  The main harness, and the harness layer that runs plugin agents on Codex or
  Claude Code
- [`packages/codex`](packages/codex): `@tack/codex`, the Codex subagent
  provider
- [`packages/attach`](packages/attach): `@tack/attach`, the Remote methods
  behind `tack run --attach` and `tack agent`
- [`packages/mcp`](packages/mcp): `@tack/mcp`, MCP servers for every profile
- [`packages/compute`](packages/compute): `@tack/compute`, the one route to
  compute
- [`packages/lab`](packages/lab): `@tack/lab`, records in molab's workspace
  format
- [`packages/devkit`](packages/devkit): `@tack/devkit`, the code the
  development plugins share, and the Judicious engineering skills every
  worker follows
- [`packages/autodev`](packages/autodev), [`packages/superagent`](packages/superagent):
  The autodev loop and the GitHub superagent
- [`packages/research`](packages/research): The molab tools, the binding of
  executions to sessions, and the Research canvas
- [`packages/molplot`](packages/molplot): The MolPlot viewer tools
- [`packages/manuscript`](packages/manuscript), [`packages/taskforge`](packages/taskforge):
  The manuscript and taskforge method plugins
- [`packages/ui`](packages/ui): `@tack/ui`, Tack's brand for the DSH browser
  shell and the `tackTasks` projection
- [`bundles`](bundles): The bundle layers that profiles are composed from:
  `base`, `run`, `subagents`, `supervise`, `research` and `research-run`
- [`examples/plugin-echo`](examples/plugin-echo): The reference plugin
- [`scripts`](scripts): The runtime-closure review, the taskforge neutrality
  check and the shared plugin viewers
- [`tests`](tests): Unit suites, with scripted model and molab servers

## Contributing

Changes are submitted as pull requests against the `dev` branch and must pass
`npm run lint`, `npm run typecheck` and `npm test`. Moving to a new DSH release
means setting every `@deepseek-ai/*` pin to the same exact version, running
`npm install`, reviewing the output of `node scripts/runtime-closure.ts diff`
and recording the decisions with `node scripts/runtime-closure.ts write`; a
runtime package that has not been classified fails the tests. The build
regenerates the Typert contracts of `@tack/attach` with the pinned
`@deepseek-ai/dsh-typert-generator`, so a changed Remote surface appears as a
diff there.

## License

Tack is distributed under the [BSD 3-Clause License](LICENSE).
