<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/tack-wordmark-on-dark.svg">
    <img src="docs/assets/brand/tack-wordmark.svg" alt="Tack" width="180">
  </picture>
</h1>

[![CI](https://img.shields.io/github/actions/workflow/status/MolCrafts/Tack/ci.yml?label=CI)](https://github.com/MolCrafts/Tack/actions/workflows/ci.yml)

Tack runs coding and research agents from the terminal or browser. It uses
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) for its
sessions, tools, plugins, and browser shell. The research profile connects
the agent to a [Molab](https://github.com/MolCrafts/molab) workspace, where
plans, approvals, worker reports, and execution records stay together.

## Install from source

You need Git and Node.js 22.12 or later.

```sh
git clone https://github.com/MolCrafts/Tack.git
cd Tack
npm run setup
```

Setup installs dependencies, builds the workspaces, links `tack` onto
`PATH`, and runs `tack doctor`. If your npm prefix prevents linking, use
`node packages/tack/lib/bin.js` from the checkout.

## Run a task

DeepSeek is the default provider. Set its key in your environment, then
store it in Tack and check the configuration.

```sh
printf '%s' "$DEEPSEEK_API_KEY" | tack auth set DEEPSEEK_API_KEY
tack doctor
tack run "Summarize this repository and point out where its tests live."
tack web
```

`tack run` runs one task in the current directory. `tack web` starts the
browser workspace. Use `tack model list`, `tack model use <provider>/<model>`,
and `tack provider --help` to configure another provider and model. The
`supervise` profile delegates changes to subagents. Tack provides Codex
through `@tack/codex` and uses DSH's Claude Code provider.

## Work in a Molab project

Open one terminal for Molab and another for Tack.

```sh
molab serve ~/lab/projects/polymer --port 8000
```

```sh
MOLAB_URL=http://localhost:8000 tack web --profile research
```

Use the **Research** sidebar entry to inspect delegations, budgets, worker
rounds, questions, and decisions. A delegation records the goal,
authorization, and acceptance criteria. The supervisor plans and reviews
work in rounds. It pauses at the parameter, plan, dry-run, and result gates
for human input. The **Research Replay** view follows recorded events and
document versions without running the experiments again.

For a terminal view of those records, use `tack research replay --help`.
For a single research turn, use `tack run --profile research-run`.

## Profiles and plugins

Use `--profile` to select a profile and `--patch` to apply a configuration
overlay for one invocation. Tack options come before arguments forwarded to
the runtime. See `tack run --help` and `tack web --help`.

Install plugins with `tack plugin add <package|tarball|path>`. The
[echo example](examples/plugin-echo) shows how a package declares
`tack.compat` and a DSH bundle patch. The
[profile bundles](bundles) show how the built-in profiles are composed.

| Variable | Purpose |
| --- | --- |
| `TACK_HOME` | Tack configuration and session data. Defaults to `~/.tack`. |
| `MOLAB_URL` | The Molab server used by Research. Defaults to `http://localhost:8000`. |
| `TACK_BY` | Identity recorded for research actions. Defaults to the current OS user. |

## Development

- [CLI and runtime setup](packages/tack), [browser branding](packages/ui),
  and [research tools and workbench](packages/research)
- [Codex subagent provider](packages/codex) and [tests](tests)

```sh
npm run lint
npm run typecheck
npm run test:unit
```

`npm run test:agent` runs end-to-end checks with a scripted local model.
`npm run test:install` verifies installation from source.
