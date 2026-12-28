# AutoDev pipelines

Use a pipeline to investigate one source-backed gap, build candidates and
publish a verified change. The [Atomiverse example](../../packages/autodev/examples/atomiverse-rhf/README.md)
includes a runnable external evaluator, operator configuration and replay commands.

| `pipeline` | What AutoDev verifies | Timing baseline |
|---|---|---|
| `["dev"]` | A missing capability against an independent reference and tests | No timing claim |
| `["opt"]` | An existing public operation, using a measured CPU profile | Pinned checkout commit |
| `["dev","opt"]` | The feature first, then performance and correctness together | Verified feature commit |

Every strategy shares Discovery and Research. Tack takes excerpts from the
pinned Git tree and checks that the selected gap quotes an actual example or
implementation. Research identifies source paths, risks and independent checks.
An unregistered checkout returns `needs_evaluator` with that research. A
deployment controls the executable, inputs, target branch and write permissions.

## Run a series

Select the pipeline in the Autodev panel, pass JSON to `autodev_run`, or use
`tack autodev run --args-file args.json --follow` from the registered checkout.

```json
{
  "target": "MolCrafts/Atomiverse",
  "target_branch": "dev",
  "goal": "Reduce CPU time of the public RHF force call, retaining all outputs and settings.",
  "pipeline": ["opt"],
  "compute": { "local": true },
  "deliver": "local"
}
```

The same DSH session owns the job and each provider call. The panel shows
candidate history, paired timings, checks, review links and Molab references.
Use `tack autodev status RUN_ID --follow` or `tack autodev cancel RUN_ID`.
With `--follow`, a blocked series or unresolved review exits 2. A cancelled
or failed job exits 1. Read the result's `status` for the outcome.

- `verified` retains `refs/tack/autodev/RUN_ID` locally.
- `pr_open` reports the open PR when no review was requested.
- `reviewed` means the reviewer found no required changes for the final head.
- `needs_human` preserves the PR for human follow-up.
- `blocked` means a required verification or attempt budget stopped delivery.

For a PR, the operator must enable `publish: true` and the caller must specify
`"deliver": "pr"`. Add `"review": "superagent"` to request a review after
the PR exists. The [review-only service](superagent.md#review-only-service-for-autodev)
must be installed for that repository. The PR goes to the configured branch.
Before pushing, Tack checks the remote URL, target SHA and current feature
branch. Only AutoDev writes commits. The review service uses its own GitHub
App installation to post a `COMMENT` on the measured head. The PR publisher's
GitHub CLI login cannot substitute for the App. The run panel and evidence
record show the author confirmed by GitHub. A request for changes returns findings to
AutoDev. A verified revision updates the same branch and PR and gets its own
review. Three revision rounds are allowed. Stale or duplicate feedback, failed
revisions or an inconclusive assessment stop automatic updates. The workflow
leaves merging to the maintainer. Labels and automatic merge are disabled
for pipelines.

## Install an adapter

An operator adds an entry to `tack-autodev.config.adapters` through a
`tack web --patch` deployment. The three directories must exist, be separate
and have absolute paths. Example values are in
[adapter.json](../../packages/autodev/examples/atomiverse-rhf/adapter.json).

| Field | Purpose |
|---|---|
| `checkout`, `target`, `branch` | Dedicated Git checkout, GitHub owner/repo and upstream branch |
| `workloads` | Map from supported workload IDs to public descriptions sent to discovery |
| `editable` | Exact source paths or directory prefixes ending in `/` |
| `evaluator` | External directory containing executable `evaluate`, inputs and references |
| `labRoot` | Separate Molab workspace for logs, permanent evidence and temporary builds |
| `tests` | Required names of passing test suites, each with a positive count and no failures or skips |
| `policy` | `pairs` (7–100), `minReduction` and `maxRegression`, both fractions |
| `attempts`, `maxAccepted` | Proposal budget per stage (1–10, default 3), maximum accepted opt commits (default 1) |
| `local`, `remote` | Explicitly allowed local execution or molq jobs with this many CPUs (`{"cpus": 16}`) |
| `publish` | Permit opt-in delivery through Git and `gh` on this host |

A pipeline may make as many agent calls as its `attempts` can use: three per
attempt of each stage, plus discovery, delivery and three review rounds, and never fewer than 48. `maxTotalAgents` in the `tack-autodev` row config sets
another limit. A pipeline that reaches it ends with an error that says so; the
attempt under way is not counted as rejected.

An agent supplies structured source replacements. Tack verifies paths,
regular file modes and unique source anchors and applies edits in a private
Git index. The user's checkout, index and branch remain in place. A
read-only inspection precedes native execution. Repository benchmark paths
are excluded from discovery and editing. Keep the evaluator and undisclosed
inputs outside the checkout. Configure provider isolation separately.
Read-only prompting and source filtering alone cannot sandbox native
builds. Use a trusted, isolated worker with dedicated credentials, filesystem
permissions and network controls for unfamiliar code. Local execution
requires both deployment permission and `compute.local: true` on the request.

For molq, omit `compute.local` and configure `remote` with `cpus`.
Install `@tack/compute` and register a cluster as described in
[Compute](compute.md). Checkout, evaluator and request directory must be
on storage the cluster's machine sees at the same paths. The job may write
there, so Tack compares the evaluator, the request and the checkout (commit,
tracked and new files) before and after it and drops the result when one
changed. The job runs in a fresh
directory and writes `response.json` there. The
adapter should resolve its relative `work` directory before switching cwd.
Pin the machine's image and configuration in molq. A changed environment
invalidates a frozen contract.

## Evaluator protocol

Tack invokes `evaluate REQUEST_JSON RESPONSE_JSON` with separate arguments.
Each response must echo `id`, `op` and `evaluatorHash`. The host hashes every
regular file in the installation before and after each call. Symlinks are
rejected. Store generated files under `work`. The request includes the
checkout, workload ID and original base SHA.

1. `prepare` returns `manifest` with the workload, oracle, reproduction
   instructions, environment (hardware, compiler, flags, threads), and cases.
   Each case has an ID, role, SHA-256 input and oracle hashes and absolute
   tolerances. Timing requires distinct primary and holdout inputs.
2. `profile`, `check` and `measure` receive the manifest, contract digest,
   baseline and head SHAs and ordered `trials`. Return `baseline`, `head`,
   `contract`, `tests` and `samples`. Each sample echoes `caseId`, `sha` and
   `round` and supplies positive integer `ns` and external absolute `errors`
   for all declared metrics. Include observations needed to audit the errors.
   A profile also returns a nonempty `profile` string. Keep profiling off
   during timing. For a newly added feature, `check` evaluates the candidate
   without requiring an older version to implement the missing operation.
3. The host checks every observation, including warm-ups. The first pair
   warms both binaries. The remaining pairs alternate AB/BA from a random
   start. The reported saving is the median of `1 − candidate/base` for each
   pair. The 95% percentile interval uses 10,000 reproducible bootstrap draws.
   Default gates require at least 5% primary saving and a lower bound above
   zero. A holdout whose upper bound is below −3% fails. A small sample
   describes these inputs and conditions only.
4. Later opt candidates are assessed against their immediate parent. A
   new final measurement compares the cumulative head to the fixed timing
   baseline. If it fails, nothing is published. Failed candidates and
   diagnoses remain in Molab.

The TypeScript contracts are in [gates.ts](../../packages/autodev/src/benchmark/gates.ts).
The example implements the external process, independent reference and unit
checks in [evaluate](../../packages/autodev/examples/atomiverse-rhf/evaluate).

## Inspect and recover

Look under `projects/autodev/experiments/performance-series/runs/` in the
configured workspace. Each execution has JSON under `out/`, a journal and
registered Molab assets with SHA-256 digests. The panel also links the PR
and reviews. Recompute a timing decision offline using the published head
and evidence digest from a trusted source.

```sh
tack autodev audit measurement.json --contract contract.json --head "$HEAD_SHA" --sha256 "$EVIDENCE_SHA256"
```

This checks the raw observations against the recorded contract and rebuilds
the schedule and statistics. It ignores the stored verdict. A digest binds
the file bytes. Scientific validation still needs an independently trusted
reference and evaluator.

If final verification was interrupted before delivery, a single-patch
`["opt"]` run can resume with the original arguments plus
`"resume_from": {"runId":"…","sha256":"…"}`. Supply the successful
`opt-N` measurement digest. Use `--session ORIGINAL_SESSION_ID`. Tack
checks the sealed Molab execution, profile, source, exact parent and Git
tree, and requires an identical workload contract. It starts a fresh final
measurement. The original run ID determines the PR branch to prevent
duplicate delivery. Interrupted PR pipelines never replay automatically on
server startup. If delivery already happened, reconcile that PR first.

## Extend discovery or a strategy

Installed plugins can obtain `ctx.get("tackAutodevExtensions")` after the
AutoDev plugin starts. Register a `GapSource` with `registerSource(name,
source)` or a `Strategy` with `registerStrategy(name, strategy)`. Both return
a disposer. Select them in the deployment with
`extensions: {discovery: publicApi, opt: nativeCpu}`. The plugin exports
the registry and TypeScript interfaces from `@tack/autodev`. A source
builds a structured discovery prompt. A strategy receives the pinned
snapshot, approved paths, shared research, feedback, current diff and
profile, and returns an explained `Patch`. All extensions still go through
the same host verification and delivery code.
