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
| `packages/tack/` | the `tack` CLI (`src/bin.ts`, `cli.ts`, `plugin-commands.ts`, `profiles.ts`, `doctor.ts`, `runtime/`) and `runtime-closure.json` |
| `packages/plugins/` | `@tack/plugins`: Tack's own runtime plugins (tool mask, job wait, approval fail-closed, subagent turn notice, …) |
| `packages/attach/` | `@tack/attach`: owner-only `attach.*` Remote methods for `tack run --attach` / `tack agent` |
| `packages/main/` | `@tack/main`: the main harness — the session's agent runs on Codex or Claude Code as LLM routes `codex/…`, `claude-code/…` (one native turn per step, DSH tools over a per-session MCP bridge); DeepSeek's routes are off |
| `packages/codex/` | `@tack/codex`: Codex as a DSH subagent provider over the official `codex app-server` protocol |
| `packages/mcp/` | `@tack/mcp`: the MCP servers of `$TACK_HOME/mcp.json` (`tack mcp`), keys from the credential store or key files, each run by DSH's `dsh-mcp-client`; in every profile |
| `packages/harness/` | `@tack/harness`: Tack's harness layer: a cordis host for plugins (`tools`/`instructions`/`roles` services) run on a switchable harness (Codex app-server, Claude Agent SDK) with plugin tools served over MCP; headless official-CLI descriptions for compute jobs; Harbor-layout records and ATIF via Harbor's converters |
| `packages/autodev/` | `@tack/autodev`: the autodev loop on DSH's workflow engine; `autodev_run`, `tack autodev`, the Autodev panel |
| `packages/compute/` | `@tack/compute`: the one route to compute: molq to the registered cluster (Lavas), one ledger in tack web, each job bound to a session and carried as a DSH job; `compute_*` tools, `tack compute` |
| `packages/research-jobs/` | `@tack/research-jobs`: every molab execution Research starts (`tools/post-execute` on `molab_start_execution`) kept in a ledger and carried as a `research` job in its session; the Research tab |
| `packages/devkit/` | `@tack/devkit`: library shared by autodev and superagent: terminal commands reach `tack web` (starting it when needed), and every run opens or joins a session there |
| `packages/lab/` | `@tack/lab`: writes plugin runs, documents and files in molab's on-disk workspace format (workspace · workflow · knowledge) without depending on molab; the records follow the session's DSH workspace |
| `packages/research/` | `@tack/research`: plain `molab_*` tools (runtime-neutral `ToolSpec`s in `src/tools/`, DSH adapter in `src/dsh/`) |
| `packages/molplot/` | viewer capability (`molplot_*`) |
| `packages/ui/` | `@tack/ui`: Tack brand for the DSH browser shell |
| `packages/trajectory/` | `@tack/trajectory`: Codex / Tack / DSH sessions to ATIF v1.8, validation, blind grading |
| `packages/benchmark/`, `packages/manuscript/`, `packages/reproduce/` | Tack methods (orchestrator + subagents over one molab project); `manuscript` and `reproduce` are data-only (`cordis.patch.yml`) |
| `packages/paper-core/` | `@molcrafts/paper-core`: shared paper tooling, no DSH dependency |
| `bundles/` | profile compositions as `cordis.patch.yml` layers: `base`, `run`, `research`, `research-run`, `subagents`, `supervise` |
| `examples/plugin-echo/` | a complete one-tool reference plugin |
| `scripts/` | `runtime-closure.ts`, `check-no-molab.ts`, `check-taskforge-neutral.ts`; `plugin-viewers/`: the shared graph view (Knowledge, FlowGram) each plugin's browser client gets at build time |
| `tests/` | `unit/`, plus fakes (`fake-molab.ts`, `superagent-fakes.ts`, `research-harness.ts`) |
| `docs/specs/` | design specs (`paper-plugins.md`, `taskforge.md`, in Chinese) |

A Tack plugin is an npm package with `keywords: ["tack-plugin"]`, an optional
`tack.compat` semver range, and `dsh.bundle.patch` pointing at its
`cordis.patch.yml`. It may declare CLI commands in `tack.commands`
(`{name: {description, module}}`); each becomes `tack <name>`, run in-process
through the module's `run(argv, context)` (`packages/tack/src/plugin-commands.ts`).
A package's CLI belongs there, not in a separate bin or in Tack's own `cli.ts`.

**Compute.** Tack does not schedule compute itself. `molab_start_execution`
dry-runs the experiment's workflow and then asks molab to start an attempt,
on this machine by default or on a registered compute target via molq (the
job/scheduler layer); `molab_cancel_execution` cancels the molq job too.
After starting, the agent schedules its own check (DSH schedule tools);
Tack polls nothing. In `docs/specs/paper-plugins.md` §8.1, molab submits
reproduce compute through molq. Question authoring, blind solving and grading
are specified in `docs/specs/taskforge.md`.

## Design preferences

- **The runtime is used as published.** Every `@deepseek-ai/*` package is
  pinned to the same exact version (no ranges, no mixed versions; enforced by
  `tests/unit/isolation.test.ts`). Installed package files are not patched;
  the web shell and its plugins are composed through their public slots.
  Experimental packages are not installed; DeepSeek's account, telemetry and
  feedback rows stay disabled.
- **Every runtime package is reviewed.** Each one is classified in
  `packages/tack/runtime-closure.json` (source group, class, decision: use,
  compose, disable or forbidden); an unclassified package fails verification
  (`tests/unit/closure.test.ts`).
- **Only Tack's adapters import the runtime**: the runtime module of the CLI,
  the research plugin's DSH adapter, `@tack/codex` and `@tack/mcp`
  (`isolation.test.ts`). Research tools
  are runtime-neutral `ToolSpec`s behind a `dsh/` adapter.
- **Delegation goes through DSH's own subagent tools.** Claude Code and the
  in-process subagent are DSH's plugins; `@tack/codex` is the only place that
  implements DSH's subagent contract or touches `@openai/*`, and its vendored
  protocol must match the installed Codex release. Tack drives no subagent
  itself and wraps no SDK outside the harness layer
  (`tests/unit/architecture.test.ts`). `@tack/harness` is the one place that
  runs agents for Tack's own plugins (Codex by spawning the CLI's app-server,
  Claude Code through `@anthropic-ai/claude-agent-sdk`); plugins never import
  a harness SDK (docs/specs/taskforge.md §3).
- **Approvals fail closed.** In web mode an approval with no connected page
  is denied at once, and after a bounded wait when one is connected.
- **C1: the paper plugins never mention molab.** No `molab` (any case) in
  `packages/paper-core`, paths included; host
  mappings live only in the spec and in Tack's bundle configuration
  (`npm run lint:c1`). molq, Lavas and wisehub are the compute layer and are
  not restricted. The spec's other hard constraints (C2–C7, §1.3) apply to
  the paper plugins.
- **Plugin tooling.** `@molcrafts/paper-core` is a plain library with no DSH
  dependency.

## Testing

Tests run under rstest (`rstest.config.ts`): `tests/unit/**/*.test.ts`,
Node environment, in parallel, 30 s per test. Standard (TC39 2022-03)
decorators are enabled for `@tack/attach`.

- **Unit tests only.** There are no end-to-end suites: nothing boots
  `tack web`, drives a model or installs from source. A test that needs the
  built `tack` runs a short command (`tack config dump`, …) and nothing more.
- **No key needed.** molab is faked (`tests/fake-molab.ts`).
- Guard tests (`isolation`, `closure`, `architecture`) enforce the design
  rules above; a runtime update must keep them green.

## Build and gates

```bash
npm run setup              # npm ci, build, link `tack`, run `tack doctor`
npm run build              # every workspace package (attach regenerates its Typert contracts)
npm run lint               # rslint --type-check, then lint:c1 (no molab in paper plugins)
npm run typecheck          # tsc -p tsconfig.json --noEmit
npm test                   # build, then every test (tests/unit)
node scripts/runtime-closure.ts diff     # unreviewed / stale / forbidden runtime packages
```

CI (`.github/workflows/test.yml`, MolCrafts CI pinned at `3cc26f4`) runs on
every push and on PRs to `dev` and `master`: build, lint, typecheck and
`npm test`; and the workflow policy check. Lint config is
`rslint.config.ts` (recommended JS/TS rules, `packages/*/lib/**` ignored);
TypeScript is strict with `noUncheckedIndexedAccess` and
`verbatimModuleSyntax`. A new package's `src` must be added to the root
`tsconfig.json` and to the root `build` script.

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

User documentation is `README.md` (install, usage, plugins, subagents,
workflows, research, attach, runtime updates, environment); design specs live
in `docs/specs/`. Scripts carry a header comment stating what they do and how
to run them. No further documentation rules are stated in the repository.

## Workflow

Development happens on `dev` (`docs/specs/paper-plugins.md`, v0.8); CI
accepts PRs to `dev` and `master`. Feature branches merge into `dev`
(`Merge branch 'feat/…' into dev`), with conventional commit subjects
(`feat(scope): …`, `ci: …`).
