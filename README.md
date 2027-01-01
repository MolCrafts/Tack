<h1>
  <img src="docs/assets/brand/tack-wordmark.svg" alt="Tack" width="180">
</h1>

[![CI](https://img.shields.io/github/actions/workflow/status/MolCrafts/Tack/test.yml?label=CI)](https://github.com/MolCrafts/Tack/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)

## Vision

When an agent comes back with a result, you should be able to see what you
asked for, which decisions you made together and which jobs produced the
evidence. Tack keeps that history in a session you can follow from the
terminal or the browser.

[Usage guide](docs/guide/usage.md) · [Research](docs/guide/research.md) ·
[How Tack works](docs/guide/design.md)

## Review a plan in the browser

After [installing Tack](#install-from-source), start the workbench from a
project directory with `tack web`. In a second terminal, use the launch link
printed by the first terminal to connect to that workbench.

```sh
tack agent login '<launch link>'
tack run --attach --plan "Trace the input parser and propose tests for empty files."
```

Open the session in the browser to review the plan, ask for a change or
approve it. The terminal command exits with status 3 when the plan needs a
decision. The session stays available in the workbench.

For a single answer in the terminal, run
`tack run "Where does this project validate its inputs?"`.
Use `tack check main` to check the agent connection.

## Drive Tack from another agent

The browser is one client. Claude Code, Codex or any MCP client can start
tasks, answer plan reviews, follow jobs and run a session's tools through
`tack mcp serve`. A script can do the same with `tack agent`, which prints
JSON and exits with fixed codes. Both find a running `tack web` of the same
home without a pasted login.

```sh
claude mcp add tack -- tack mcp serve
tack agent sessions --waiting
tack agent invoke <session> lab_plan_read '{"name":"tg-plan"}'
```

molab Plans grow by appended segments, written only through `@tack/lab`
(`lab_plan_*`, `tack lab plan`). See
[Drive Tack from another agent](docs/guide/attach.md).

## How sessions and plugins work

Tack builds on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
for sessions, tools and the browser shell. The browser, agent tools and
attached terminal commands read the same task state from the running server.
Each background job belongs to a session. Open its Jobs list to follow a
worker, then select the plugin panel to inspect the work in detail.

## Work in a molab project

Start molab on the project you want the agent to read, then open Tack with
the research profile.

```sh
# In one terminal
molab serve ~/lab/projects/polymer --port 8000

# In another terminal
MOLAB_URL=http://localhost:8000 tack web --profile research
```

A research session can read existing runs and notes, plan an experiment, and
submit a workflow after a dry run and budget confirmation. The Research tab
shows the project's documents and runs on a canvas. Open a document to read it,
or double-click a run to see its molab page beside the graph. See the
[research guide](docs/guide/research.md) for workspace scope and budget setup.

## Install from source

You need Git, Node.js 22.12 or later, and a working Codex or Claude Code login
to run an agent.

```sh
git clone https://github.com/MolCrafts/Tack.git
cd Tack
npm run setup
```

Setup installs dependencies, builds the workspaces, links `tack` onto
`PATH`, and runs `tack doctor`. If your npm prefix prevents linking, use
`node packages/tack/lib/bin.js` from the checkout.

Use `tack model list` and `tack model use <provider>/<model>` to choose a
configured model. The [usage guide](docs/guide/usage.md) covers profiles,
plugin installation and remote sessions.

## Configuration

| Variable | Purpose |
| --- | --- |
| `TACK_HOME` | Profiles, sessions, and settings. Defaults to `~/.tack`. |
| `TACK_WEB_URL` | Tack server for `tack agent`, `tack mcp serve` and plugin commands. Defaults to the last login, else a running `tack web` of this home. |
| `MOLAB_URL` | Molab server for Research. Defaults to `http://localhost:8000`. |
| `MOLAB_TOKEN` | Access token for an authenticated molab server. |
| `MOLPLOT_PYTHON` | Python interpreter used to load MolPlot. |

Tack reads `.env` from the working directory or `$TACK_HOME`. See
[Using Tack](docs/guide/usage.md) for credentials and provider configuration.

## Source and contributing

- [CLI and runtime composition](packages/tack), [main agent](packages/main),
  and [browser UI](packages/ui)
- [Research](packages/research), [Spur](packages/spur),
  [Rein](packages/rein), [Compute](packages/compute),
  and [Taskforge](packages/taskforge)
- [Profile bundles](bundles), [reference plugin](examples/plugin-echo),
  [user guides](docs/guide), and [design specs](docs/specs)

Submit pull requests against `dev`. Run the following checks before opening
a pull request. The unit suite runs without provider credentials.

```sh
npm run lint
npm run typecheck
npm test
npx playwright install chromium
npm run test:browser
```

Set `TACK_SCREENSHOTS` to an output directory to save the browser suite’s
light and dark screenshots. The suite uses temporary homes and local fixtures.

See the [runtime update guide](docs/guide/runtime-updates.md) when changing
the pinned DeepSeek Harness version.

## License

Tack is under active development and distributed under the
[BSD 3-Clause License](LICENSE).

## Development and compute

| Plugin | What it does |
| --- | --- |
| [Research](docs/guide/research.md) | Connects a session to a molab project for planning, execution and review. |
| [Spur](docs/guide/spur.md) | Develops a project by itself: a census finds the work, a lead hands each item to one worker, one reviewer checks it, and it is merged. |
| [Hone](docs/guide/hone.md) | Makes one component faster: a swarm tries different approaches at the same time, a locked verifier judges speed and accuracy, and the best goes on. |
| [Rein](docs/guide/rein.md) | Reads code: reviews changes and answers questions, on this machine. Its GitHub bot is off by default. |
| [Footage](docs/guide/footage.md) | Records every agent, tool call and command, and shows the whole swarm, every call, and one agent's story. |
| [Compute](docs/guide/compute.md) | Submits jobs through molq to the registered cluster and tracks their status and output in the owning session. |
| [Taskforge](packages/taskforge/README.md) | Authors and evaluates research questions as Harbor tasks, with batch progress in the workbench. |
| [Manuscript](packages/manuscript/cordis.patch.yml) | Coordinates research, figures, writing, and review from a molab project. |

Use [Drive Tack from another agent](docs/guide/attach.md) to start or follow
work from the terminal, a script or another agent against a running `tack web`. The [subagents guide](docs/guide/subagents.md)
explains how delegated work runs.
