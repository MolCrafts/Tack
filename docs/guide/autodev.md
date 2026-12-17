# Autodev

`@tack/autodev`, on every profile except `supervise`, runs **autodev**:
Tack's autonomous development loop, a script on DeepSeek Harness's own
workflow engine (`dsh-workflow-ptc`; the model can still write ad-hoc
scripts with DSH's `workflow` tool). Every `agent()` in it runs on the run's
provider: `codex` by default (`provider` in the `tack-autodev` row config),
or `claude-code`, `spawn`, … for one run.

For independent evaluation, see [AutoDev pipelines](autodev-pipelines.md).
Use `["dev"]`, `["opt"]` or `["dev","opt"]` in `args.pipeline`.
They share discovery, preserve external evidence and can request
[read-only PR review](superagent.md#review-only-service-for-autodev).
The [Atomiverse example](../../packages/autodev/examples/atomiverse-rhf/README.md)
uses the optimization path. Omitting `pipeline` selects the classic workflow.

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
- **From the browser:** choose **Autodev** under the composer or in the pane's
  **New tab** menu. Start a run in the open conversation with JSON `args` and a worker provider.

The classic Autodev panel groups items by wave. Pick a run, select a phase to see
its calls, or open an item for its speed gates, steps and outstanding needs.
**Run logs** shows agent outcomes, timing, narration and the return value.
**Cancel run** is available for a live run Tack can cancel.
The run's session shows the same run as DSH's workflow node,
and receives the return value. The board is kept in
`$TACK_HOME/autodev/board.json` (`persist`, on by default). A run that was
going when Tack stopped shows as interrupted. Publishing pipelines require explicit recovery. For other runs with `resumeOnStart: true` in
the `tack-autodev` row config, it is run again on start: same args and
provider, in the same session. DSH's engine keeps no checkpoint, but the loop
follows its ledger, so the new run continues where the ledger stands.

Registered pipelines write to the operator’s separate `labRoot`. Other runs are written to the session's workspace in molab's format (the
molab workspace enclosing the working directory, else the DSH workspace
containing it), so it outlives the process and molab's workbench shows it:
`projects/autodev/experiments/autodev/runs/…/executions/eNN/` with its
status, one journal task per phase and per `agent()` call, the log lines in
`run.log` and the return value in `out/result.json`.

## Classic workflow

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
    it. The ledger lives outside the repository
    (`<repo>/../.tack-autodev-ledgers/<target>.md`, or the `ledger` argument)
    and is never committed, so no branch or PR carries it. Workers also never
    commit run logs, job ids or timing tables; those go in their summaries.

**Compute runs on Lavas.** Every backend is built, tested and timed as Tack
compute jobs ([Compute](compute.md)), CPU included: workers write a run script and submit it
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
while a GPU path misses its speed target against CPU, Optimize keeps going past
`optimize_rounds`, up to `max_optimize_rounds` (default 8), and stops after
three rounds without a kept gain. Performance work must beat the target branch
by `min_speedup` (default 1.05×). A GPU path must reach `gpu_min_speedup`
(default 2.0) against CPU. GPU paths may use device-specific algorithms
that match the CPU reference within tolerance. Every backend that ran must
pass its tests and stay within tolerance. A backend that could not run anywhere is reported
`build-only` and stays pending in the ledger.

**Representative benchmarks.** Speed is measured on a system of the size and
shape real users run, never on the small decks that pin correctness
(`benchmark_rule` describes it for the target). A fast path, dispatch gate or
tuning that only applies to the benchmark's size, shape or component count is
rejected: every optimization must hold on the general path.

**Unfinished work keeps iterating.** An item that missed a gate but left a
kept branch (too slow, a backend off, a failed port or verify) is not blocked:
the next wave continues it on that branch first, reusing its research, telling
the worker where the last attempt stopped, and the census fills only the
remaining slots. The ledger lists it under `## in_progress`. After
`max_item_attempts` attempts (default 4) it is blocked. Only items with no
branch (research blocked or failed) are blocked at once. The next run's census
returns `## in_progress` entries first with `continue_branch` so work can
continue across runs.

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
  below the oracle target or while a GPU path misses its target against CPU).
- `min_oracle_speedup`: a number, or numbers per backend. Default 1.2.
- `gpu_min_speedup`: minimum GPU speedup against CPU. Default 2.0.
- `max_item_attempts`: default 4 (waves one unfinished item may take).
- `allow_build_only`: default true.
- `compute`: `image` (default: Tack's default image), `gpus`, `cpus`,
  `memory_gib`, `time_limit_seconds`, `run_root`, `mounts`; `{"enabled": false}`
  keeps everything on this host. The cluster is Tack's (see [Compute](compute.md)).
- `intermediates`: extra cleanup patterns.
- `benchmark_rule`: what a representative speed benchmark is for this target.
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
belongs to. It also carries [Judicious](https://github.com/Roy-Kid/judicious):
every `agent()` prompt a loop sends ends with its rules and the path of each
of its skills (`reuse`, `critique`, `polish` and the rest), read-only steps
included.
`"deliver": "pr", "handoff_label": "tack"` opens a PR per landed item with the
superagent's label. The superagent then treats the labeled PR as a handoff: it
checks out the PR's own branch, makes CI pass, answers review and resolves
conflicts, without widening the scope.
