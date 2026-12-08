# Tack

[![CI](https://img.shields.io/github/actions/workflow/status/MolCrafts/Tack/test.yml?label=CI)](https://github.com/MolCrafts/Tack/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-blue)](LICENSE)

Tack is an agent harness: a command-line program that gives one task to a
language-model agent from the terminal, or serves the agent in a browser. It
is a thin layer over
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH),
pinned to one exact version. The agent loop, tools, sessions, web shell and
plugin system are DSH's; Tack adds its own home directory, model and provider
configuration, named profiles, a Codex subagent provider, and tools that bind
an agent to a [molab](https://github.com/MolCrafts/molab) workspace. Tack is
written in TypeScript, runs on Node.js, and is extended by plugins distributed
as npm packages.

A general-purpose agent can run a simulation, but the only record of the
experiment is its own session, nothing stops it from starting compute that
nobody approved, and a conclusion it reports need not point at any result.
Tack is built so that agent-driven research is recorded in molab. A research
session is bound to one molab scope: the agent reads what already exists
there, starts an execution only after a person has approved a dry run of it,
and writes plans, observations and findings as molab knowledge documents that
cite the runs and files they rest on. A research method is a plugin over the
same tools that directs a set of roles running as separate subagents, so that
a role sees only what its task names, and a reviewer can run on a different
model from the one that did the work. Tack itself is kept small: a
piece of the runtime is replaced by Tack's own only after it has been used as
published.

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
npm run test:install
```

`npm test` builds the packages and runs the unit and integration suites
against a scripted local model, so no provider key is needed.
`npm run test:install` installs from a copy of the checkout and exercises the
installed `tack`; `npm run test:live` runs one turn against DeepSeek when
`DEEPSEEK_API_KEY` is set.

Tack reads these environment variables:

| Variable | Meaning |
| --- | --- |
| `TACK_HOME` | Tack's home, which holds profiles, sessions and settings; default `~/.tack` |
| `DEEPSEEK_API_KEY` | Key of the default provider; other providers use their own names, and `tack auth set` stores a key in the home |
| `MOLAB_URL` | Address of the `molab serve` a research profile works on; default `http://localhost:8000` |
| `MOLAB_TOKEN` | Bearer token, when molab runs with `--auth` |
| `MOLPLOT_PYTHON` | Python interpreter that imports MolPlot |
| `TACK_REVIEW_PROVIDER`, `TACK_REVIEW_MODEL` | Provider and model for the reviewing roles of `@tack/manuscript` |
| `TACK_WEB_URL` | Address of the `tack web` that `tack run --attach` and `tack agent` talk to; default the last login |

## Example

A provider key is stored once; `tack run` then answers one task and exits, and
`tack web` serves the browser interface. Flags that belong to Tack
(`--profile`, `--patch`, `--model`) come first, and everything after the first
token Tack does not recognise is passed to the application unchanged:

```sh
printf %s "$DEEPSEEK_API_KEY" | tack auth set DEEPSEEK_API_KEY
tack doctor
tack run "list the files in this directory"
tack run --profile supervise "npm test fails; get it passing"
tack web --port 0 --no-open
```

A research session works on the node of a molab workspace that `molab serve`
was started on, here a project, and molab refuses anything above that node:

```sh
molab serve ~/lab/projects/polymer --port 8000
MOLAB_URL=http://localhost:8000 tack web --profile research
```

A plugin is an npm package that declares a bundle layer and the Tack versions
it supports:

```json
{
  "keywords": ["tack-plugin"],
  "tack": { "compat": ">=0.2.0 <1.0.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

## Capabilities

- Command line
  - `tack run`: one task from an argument or from standard input
  - `tack web`: the DSH browser interface on Tack's home
  - `tack doctor`: runtime, home and profile state; the composed
    configuration (`--dump-config`); the registered tools (`--tools`)
  - `tack model`, `tack provider`, `tack auth`: default model, provider
    routes and stored keys
  - `tack plugin`: `add`, `remove`, `enable`, `disable`, `list`
  - `tack run --attach`: the task run on a running `tack web` instead of a
    local runtime, with a chosen mode, permission preset and model, or in
    plan mode
  - `tack agent`: `login`, `catalog`, `status`, `wait`, `send`, `answer`,
    `plan`, `route`, `stop` for the sessions of a running `tack web`, with
    JSON output
- Profiles
  - `default`: the headless stack behind `tack run`
  - `web`: the browser shell behind `tack web`
  - `supervise`: an agent that reads and answers, and hands every change to
    a subagent
  - `research`: the browser shell with the molab tools, approval and
    scheduled checks
  - `research-run`: the molab tools on the headless stack, for reading and
    recording
  - Patch overlays applied over a profile for one invocation (`--patch`)
- Models and providers
  - Default provider: DeepSeek
  - Built-in catalogues, among them Anthropic, OpenAI, Google and OpenRouter
  - Custom endpoints: `openai-completions`, `openai-responses`,
    `anthropic-messages`
  - A different model for one run (`tack run --model`)
- Subagents
  - Claude Code: `subagent_claude_code`, DSH's own plugin, run under Claude
    Code's `auto` permission mode
  - Codex: `subagent_codex`, provided by `@tack/codex` over the
    `codex app-server` protocol, with output schemas and Codex's own error
    messages
  - Waiting: a shell `sleep` is refused while a subagent or background job
    is running
- Attach (`@tack/attach`), on the `web` and `research` profiles
  - Nine owner-only Remote methods in the `attach` namespace, served over
    the DSH Gateway's HTTP carrier
  - Plan reviews, questions and tool approvals answered by the caller, or
    routed to the browser
  - Loadable by any DSH distribution that mounts the web host
- Workflows (`@tack/workflows`), on every profile except `supervise`
  - Saved workflows run by name on DSH's workflow engine: `workflow_list`,
    `workflow_run`
  - Sources: `.tack/workflows/*.js` and `.claude/workflows/*.js` in Claude
    Code's format; `.grok/workflows/*.rhai` listed but not run
  - Worker provider per run: `codex` by default, or `claude-code` or `spawn`
  - Workflows panel in the browser sidebar: start, progress per phase and
    agent, cancel
  - `auto-iterate`: closes a code base's gaps against a reference
    implementation wave by wave, without supervision
- molab research tools (`@tack/research`)
  - Reading: `molab_context`, `molab_read_outputs`
  - Preview: `molab_dry_run`
  - Declaring: `molab_create_experiment`, `molab_create_run`
  - Executing: `molab_start_execution`, which starts an attempt only on a
    one-shot approval through DSH's approval service; `molab_cancel_execution`
  - Recording: `molab_write_knowledge`, `molab_delete_knowledge`, for the
    classes `Note`, `Goal`, `Literature`, `Report`, `Finding`, `Plan`,
    `Roadmap`, `Todo`, `Milestone`, `Observation`, `Hypothesis`, `Decision`
    and `Manuscript`
  - Notes in force: the persona variable `{{molab_active_notes}}`
- Viewers
  - MolPlot: `molplot_chart`, `molplot_serve`
  - MolVis: `molvis_stage`, `molvis_sketch`
- Methods, installed with `tack plugin add` into the `research` profile
  - `@tack/manuscript`: a LaTeX manuscript written from a project's molab
    record, with Literature, Figure, Author, Critic and Reviewer roles; the
    Reviewer reads only the compiled PDF
- Plugins
  - Format: an npm package with the `tack-plugin` keyword, a `tack.compat`
    range and a DSH bundle patch
  - Installation by a bundled pnpm, from a registry name, a tarball or a
    path
- Runtime
  - DSH pinned to one exact version for every `@deepseek-ai/*` package
  - Every installed runtime package classified in
    `packages/tack/runtime-closure.json`
  - DeepSeek's account sign-in, telemetry and feedback switched off

## Documentation

Tack has no separate manual.

- `tack --help`, and `tack run --help` and `tack web --help` for the options
  of the two applications; `tack agent --help` for the session commands
- [`packages/workflows/workflows/auto-iterate.js`](packages/workflows/workflows/auto-iterate.js):
  the shipped workflow, with its arguments
- [`bundles`](bundles): the patch file of each bundle states what it composes
  and why
- [`packages/manuscript/cordis.patch.yml`](packages/manuscript/cordis.patch.yml):
  the roles and procedure of the manuscript method
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the
  runtime, its tools and its plugin conventions
- [Issue tracker](https://github.com/MolCrafts/Tack/issues)

## Directory organization

- [`packages/tack`](packages/tack): The `tack` command and the record of
  reviewed runtime packages
- [`packages/plugins`](packages/plugins): `@tack/plugins`, Tack's own runtime
  plugins: the `tack run` command line, headless start-up, waiting on jobs
  and the tool mask
- [`packages/codex`](packages/codex): `@tack/codex`, the Codex subagent
  provider
- [`packages/attach`](packages/attach): `@tack/attach`, the Remote methods
  behind `tack run --attach` and `tack agent`
- [`packages/workflows`](packages/workflows): `@tack/workflows`, saved
  workflows and the Workflows panel
- [`packages/research`](packages/research): `@tack/research`, the molab tools
- [`packages/molplot`](packages/molplot), [`packages/molvis`](packages/molvis):
  The MolPlot and MolVis viewer tools
- [`packages/manuscript`](packages/manuscript): `@tack/manuscript`, the
  manuscript method plugin
- [`packages/ui`](packages/ui): `@tack/ui`, Tack's brand for the DSH browser
  shell
- [`bundles`](bundles): The bundle layers that profiles are composed from:
  `base`, `run`, `subagents`, `supervise`, `research` and `research-run`
- [`scripts`](scripts): The runtime-closure review and the live-model smoke
  test
- [`tests`](tests): Unit, integration and install suites, with scripted model
  and molab servers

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
