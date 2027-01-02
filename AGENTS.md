# AGENTS.md — Tack

The single instruction file for every coding agent in this repository (Claude
Code reads it natively; Codex and others read it by name). The repository
carries no `.claude/` tree: stable decisions live here, and step-by-step
procedures live as standard Agent Skills in `.agents/skills/`.

## What this is

Tack is a thin command line (`tack`) over DeepSeek Harness (DSH). The agent
loop, tools, sessions, web shell and plugins are DSH's, pinned to one exact
version; Tack adds its own home, default model, profiles, browser brand,
subagent policy, saved workflows and a small set of Molab research tools.
Pieces of that runtime are replaced with Tack's own only after they have been
used as published. It is a TypeScript npm-workspaces monorepo (ESM, Node
>= 22.12, `npm@11`).

| Path | What |
|---|---|
| `packages/tack/` | the `tack` CLI (`src/bin.ts`, `cli.ts`, `plugin-commands.ts`, `profiles.ts`, `doctor.ts`, `runtime/`; `agent.ts` for `tack agent`, `serve.ts` for `tack mcp serve`) and `runtime-closure.json` |
| `packages/plugins/` | `@tack/plugins`: Tack's own small runtime plugins: the supervisor's tool mask, the refusal of a shell `sleep` while a job runs (DSH's shell tool only), the start of a headless run, the instance file of a running `tack web`, and `tack tidy` |
| `packages/attach/` | `@tack/attach`: owner-only `attach.*` Remote methods (sessions, tasks, plan mode, answers, jobs, a session's tools, `describeAgentApi`) behind `tack run --attach`, `tack agent` and `tack mcp serve` |
| `packages/main/` | `@tack/main`: the main harness — the session's agent runs on Codex or Claude Code as LLM routes `codex/…`, `claude-code/…` (one native turn per step, DSH tools over a per-session MCP bridge); DeepSeek's routes are off |
| `packages/codex/` | `@tack/codex`: Codex as a DSH subagent provider over the official `codex app-server` protocol |
| `packages/claude/` | `@tack/claude`: Claude Code as a DSH subagent provider over the Claude Agent SDK; `bundles/subagents` mounts it in the place of DSH's own |
| `packages/mcp/` | `@tack/mcp`: the MCP servers of `$TACK_HOME/mcp.json` (`tack mcp`), keys from the credential store or key files, each run by DSH's `dsh-mcp-client`; in every profile |
| `packages/harness/` | `@tack/harness`: Tack's harness layer: a cordis host for plugins (`tools`/`instructions`/`roles` services) run on a switchable harness (Codex app-server, Claude Agent SDK) with plugin tools served over MCP; headless official-CLI descriptions for compute jobs; Harbor-layout records and ATIF via Harbor's converters |
| `packages/spur/` | `@tack/spur`: the spur loop, run in this process with a journal per run (`src/loop/`: `run.ts` holds what a run knows, `lifecycle.ts` moves an item, `merging.ts`, `census.ts` and `closing.ts` are its rounds, `dispatch.ts` fills the places; above the workers `lead.ts` answers for an area and `chief.ts` for the run, with the area briefs of `briefs.ts`; five agent roles, each one conversation: chief, census, lead, worker, reviewer (`steps.ts`); ledger, checks, merges and clean-up are done by program; `src/backlog/` is where items wait: the run's own ledger, or a Plane or GitHub board that several runs share; `src/checkout.ts` finds the project root and decides which runs exclude each other), each agent a small run of DSH's workflow engine; `spur_run`, `tack spur`, the Spur panel |
| `packages/compute/` | `@tack/compute`: Tack's side of compute: it keeps molq's shared service up and names no cluster (clusters, budgets, accounts and presets are molq's; `compute_guide` shows agents what molq has), and keeps the ledger of the jobs Tack's own plugins submit, each carried in its session as a DSH job; `tack compute` |
| `packages/footage/` | `@tack/footage`: who called what, when and for how long, in one SQLite file (`$TACK_HOME/footage.db`), and the Footage panel (swarm, calls, one agent). It hears DSH's events and `report()` of `@tack/devkit` (`src/activity.ts`), which a plugin calls for what happens inside its agents; names and times only, never arguments, prompts, paths or contents; in every profile |
| `packages/taskforge/` | `@tack/taskforge`: authors research questions as Harbor tasks (Stage01–08), blind-solves and grades them as molq jobs; batches run in `tack web`. A validation plan's next step is decided in `src/solve/plan.ts` and carried out in `src/solve/pipeline.ts`; the job watcher is `src/watch.ts`. A person's stop is `<task>/stopped.json` (`src/shared/stop.ts`), a package has one digest (`src/flow/digest.ts`), and task records are written under `src/shared/lock.ts` |
| `packages/rein/` | `@tack/rein`: Rein reads (reviews, answers) and changes nothing. It is a second row of `@tack/codex` (provider `rein`, its role in `cordis.patch.yml`), in every profile before spur, which asks it only to approve a `chief_change`; `src/` is only its GitHub bot, off until `bot.enabled`, which asks the same provider through `delegate` of `@tack/devkit` |
| `packages/hone/` | `@tack/hone`: makes one component faster ([guide](docs/guide/hone.md)): a swarm tries different approaches at the same time (`src/loop.ts`), each agent in a worktree that `src/trees.ts` makes and removes under `.tack/hone/`, and only the locked verifier (`src/verifier.ts`) lets a version count; `tack hone`, the tools `hone_run` and `hone_board`, and the Hone panel |
| `packages/devkit/` | `@tack/devkit`: library shared by spur, rein and hone: terminal commands reach `tack web` (starting it when needed; `src/web-client.ts` is the one place that keeps logins), and every run opens or joins a session there; `src/agent-order.ts` is how a plugin tells the provider of an agent its model and effort, the conversation to go on in and that it may only read, which DSH's workflow engine cannot pass on; `src/delegate.ts` asks one agent through `ctx.subagents`, `src/git.ts` runs git; `guard/git` keeps every commit under the name git is configured with; ships the Judicious skills that Rein and spur's workers are pointed to (`skills/judicious`, a verbatim copy) |
| `packages/lab/` | `@tack/lab`: writes plugin runs, documents and files in molab's on-disk workspace format (workspace · workflow · knowledge) without depending on molab; the records follow the session's DSH workspace. As the `tack-lab` plugin (every profile) it is the one writer of molab Plans: `lab_plan_*`, `tack lab plan`; a Plan grows by appended segments. It never writes over a project's own `index.md`, and `knowledge()` refuses a Plan |
| `packages/research/` | `@tack/research`: plain `molab_*` tools (runtime-neutral `ToolSpec`s in `src/tools/`, DSH adapter in `src/dsh/`); every execution a session starts kept in a ledger and carried as a `research` job there (`src/session/`); the Research canvas (`client/`) |
| `packages/molplot/` | viewer capability (`molplot_*`) |
| `packages/ui/` | `@tack/ui`: Tack brand for the DSH browser shell |
| `packages/manuscript/` | `@tack/manuscript`: a Tack method (an orchestrator and its subagents over one molab project), data only: agent presets in `cordis.patch.yml` |
| `bundles/` | profile compositions as `cordis.patch.yml` layers: `base`, `run`, `research`, `research-run`, `subagents`, `supervise` |
| `examples/plugin-echo/` | a complete one-tool reference plugin |
| `scripts/` | `runtime-closure.ts`, `check-taskforge-neutral.ts`, `check-clients.ts` (types of the browser clients, `tsconfig.clients.json`); `plugin-viewers/`: the shared graph view (Knowledge, FlowGram) each plugin's browser client gets at build time |
| `tests/` | `unit/`, Chromium browser checks and fakes (`fake-molab.ts`, `rein-fakes.ts`, `rein-harness.ts`, `spur-world.ts`, `research-harness.ts`) |
| `docs/guide/` | the user guide, one page per subject, linked from `README.md` |
| `docs/specs/` | design specs (`taskforge.md`, `normalization.md`, `question-flow/`, in Chinese) |

A Tack plugin is an npm package with `keywords: ["tack-plugin"]`, an optional
`tack.compat` semver range, and `dsh.bundle.patch` pointing at its
`cordis.patch.yml`. It may declare CLI commands in `tack.commands`
(`{name: {description, module}}`); each becomes `tack <name>`, run in-process
through the module's `run(argv, context)` (`packages/tack/src/plugin-commands.ts`).
A package's CLI belongs there, not in a separate bin or in Tack's own `cli.ts`.

**Plans.** A molab Plan is written only through `@tack/lab` (`lab_plan_create`,
then `lab_plan_append` with the revision read); `molab_write_knowledge`
refuses one, and no plugin rewrites a Plan.

**Agents as clients.** Everything the browser does on a session is also
an `attach.*` method, so other agents and harnesses reach it through `tack
agent` (JSON, fixed exit codes) or `tack mcp serve`. A new session-level
capability adds its method to `describeAgentApi` too.

**Compute.** Tack does not schedule compute itself and knows no cluster: never
add a cluster name, limit, queue, account or scheduler key to Tack; set it in
molq. `molab_start_execution` dry-runs the experiment's workflow and then asks molab to start an attempt,
on this machine by default or on a registered compute target via molq (the
job/scheduler layer); `molab_cancel_execution` cancels the molq job too.
After starting, the agent schedules its own check (DSH schedule tools).
`tack web` follows the unfinished executions in research's ledger (molab, every
30 s) and the jobs in compute's, and tells the session when they end; a headless
run follows only the executions it started itself. That starts and decides
nothing.
Question authoring, blind solving and grading
are specified in `docs/specs/taskforge.md`.

## Design preferences

- **The runtime is used as published.** Every `@deepseek-ai/*` package is
  pinned to the same exact version (no ranges, no mixed versions; enforced by
  `tests/unit/runtime-pins.test.ts` over every workspace manifest). Installed package files are not patched;
  the web shell and its plugins are composed through their public slots.
  Experimental packages are not installed; DeepSeek's account, telemetry and
  feedback rows stay disabled.
- **Every runtime package is reviewed.** Each one is classified in
  `packages/tack/runtime-closure.json` (source group, class, decision: use,
  compose, disable or forbidden); an unclassified package fails verification
  (`tests/unit/closure.test.ts`).
- **Only Tack's runtime adapters import `@deepseek-ai/*`**: `packages/tack`
  (`src/runtime/` only), `packages/attach`, `packages/spur`,
  `packages/claude`, `packages/codex`, `packages/compute`, `packages/footage`, `packages/harness`,
  `packages/hone`, `packages/main`, `packages/mcp` and `packages/research` (`src/dsh/` only).
  Every other package names the few services it uses structurally. Research
  tools are runtime-neutral `ToolSpec`s behind a `dsh/` adapter.
- **Packages meet by name.** No source reaches into another package by a
  relative path; browser clients share `scripts/plugin-viewers/`. This rule, the
  two about imports and the table above are checked by
  `tests/unit/architecture.test.ts`.
- **Delegation goes through DSH's own subagent tools.** The in-process
  subagent is DSH's plugin; `@tack/codex` and `@tack/claude` are the only places
  that implement DSH's subagent contract, and the first alone depends on `@openai/*`. There is one
  client of `codex app-server` and one vendored copy of its protocol,
  `@tack/harness/codex`; the copy must match the installed Codex release
  (`tests/unit/runtime-pins.test.ts`; `packages/harness/scripts/codex-protocol.mjs`
  regenerates it). Tack drives no subagent
  itself and wraps no SDK outside the harness layer and those two. `@tack/harness` is the one place that
  runs agents for Tack's own plugins (Codex by spawning the CLI's app-server,
  Claude Code through `@anthropic-ai/claude-agent-sdk`); plugins never import
  a harness SDK (docs/specs/taskforge.md §3).
- **The main agent's access** is the narrower of `permissions` on the
  `tack-main` row and the session's DSH sandbox mode; every engine enforces it
  or refuses to run.
- **Tack writes in the project or in `/tmp`, nowhere else.** What it leaves on
  disk for a project (job run directories, worktrees, evidence, ledgers) is in
  that project's `.tack/`, which git ignores (`projectDir` in `@tack/devkit`);
  files read once go in the system's temporary directory and are removed.
  Tack's own state stays in `$TACK_HOME`, in few files, never one per call.
- **Commits bear the name git is configured with on the machine**, whoever makes
  them: main agent, subagent, worker or Tack's own code. Where none is set, stop
  and wait for the person; never set, invent, hard-code or override one
  (`packages/devkit/guard/git`, put on the `PATH` by `src/git-guard.ts`).
- **Jobs are submitted with molq only.** No Tack command, tool or queue submits
  for an agent, and no job gets a script file or a directory made for it.
- **Everything on disk has a limit.** A new kind of file Tack leaves behind gets
  its rule in `packages/plugins/src/tidy.ts` and in `docs/guide/usage.md`.
- **An approval nobody gives is not given.** Nothing is allowed by a timeout or
  a default. A headless run has nobody to ask, so DSH denies at once. In web
  mode DSH holds the request until a page answers it, also a page that connects
  later, and a session routed to an agent holds it for `tack agent answer`;
  there is no time limit, and stopping the turn withdraws it.

## Testing

Unit tests run under rstest (`rstest.config.ts`): `tests/unit/**/*.test.ts`,
Node environment, in parallel, 30 s per test. Standard (TC39 2022-03)
decorators are enabled for `@tack/attach`.

- CI runs unit tests and the existing Chromium gate (`npm run test:browser`).
  Only the browser gate boots `tack web`, with molab faked. Unit tests that
  need the built `tack` run short commands such as `tack config dump`.
- Tests never drive a model or install from source.
- **No key needed.** molab is faked (`tests/fake-molab.ts`).
- Guard tests (`closure`, `runtime-pins`, `architecture`, `tack-policy-rows`) enforce the rules above; a
  runtime update must keep them green.

## Build and gates

```bash
npm run setup              # commit hooks, npm ci, build, link `tack`, run `tack doctor`
npm run build              # every workspace package (attach regenerates its Typert contracts)
npm run lint               # rslint --type-check, then lint:taskforge (taskforge stays runtime-neutral)
npm run typecheck          # tsc over the sources, then scripts/check-clients.ts over the browser clients
npm test                   # build, then every test (tests/unit)
node scripts/runtime-closure.ts diff     # unreviewed / stale / forbidden runtime packages
```

Every commit and merge runs hygiene, lint and typecheck (`.pre-commit-config.yaml`);
never skip them with `--no-verify`.

A push runs every check of `.github/ci.toml`, to the end: lint, the unit tests and the
Chromium gate, each on a fresh build. GitHub repeats them on Linux for a pull request
into `master` or from a fork. Run one with `molci check test`; `molci` comes from
`uv tool install "molcrafts-ci @ git+https://github.com/MolCrafts/molcrafts-ci@v1"`. The scheme is described in
[molcrafts-ci](https://github.com/MolCrafts/molcrafts-ci/blob/dev/docs/ci.md). Lint config is
`rslint.config.ts` (recommended JS/TS rules, `packages/*/lib/**` ignored);
TypeScript is strict with `noUncheckedIndexedAccess` and
`verbatimModuleSyntax`. A new package's `src` must be added to the root
`tsconfig.json`; the root `build` runs every workspace's own `build` script, in
any order.

## Runtime updates

The pin is set by hand, one version for every `@deepseek-ai/*` package: the
version of `@deepseek-ai/dsh` on the npm `latest` tag (currently
`0.2.1-rc.5`). The `latest` tag on individual packages is stale, and
`0.2.2-alpha.3` is the `alpha` tag, not the pin. To move (Node >= 22.18 runs
the TypeScript scripts directly):

1. Set every `@deepseek-ai/*` pin in the runtime and plugin manifests to the
   same exact version.
2. `npm install`.
3. `node scripts/runtime-closure.ts diff`, review, then
   `node scripts/runtime-closure.ts write` (check its output before
   committing).
4. `npm run lint && npm run typecheck && npm test`; a changed Remote surface
   shows up in `@tack/attach`'s regenerated Typert contracts.

## Documentation

User documentation is `README.md`, a reference page (introduction, building,
example, capabilities, documentation, directory organization, contributing,
license), and the user guide in `docs/guide/` (design rules, usage, subagents,
compute, spur, rein, research, attach, runtime updates); design specs
live in `docs/specs/`. Scripts carry a header comment stating what they do and how
to run them. No further documentation rules are stated in the repository.

## Workflow

Development happens on `dev`. Feature branches merge into `dev`
(`Merge branch 'feat/…' into dev`), with conventional commit subjects
(`feat(scope): …`, `ci: …`).
