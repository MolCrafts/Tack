# @tack/taskforge

One Tack plugin with three parts — **author**, **solve**, **grade** — that turns
research materials into a validated research question delivered as a Harbor
task (schema 1.3). Design: `docs/specs/taskforge.md`.

- Runs on the Tack host (`@tack/harness`) through DSH's plugin system (cordis):
  it registers tools (`ctx.tools`), instructions (`ctx.instructions`) and the
  `answerer` role (`ctx.roles`), and uses `ctx.harness` for headless solver
  launches and notices to live sessions. The controller can be any Tack
  harness (Codex, Claude Code).
- Batches run in `tack web` (`@tack/taskforge/dsh`, in the `web` profile).
  Each batch item is bound to its own DSH session. Each of the item's
  attempts is a background job of kind `taskforge` in that session.
  Opening the session opens the Taskforge tab, which shows the item and
  takes replies. The browser, the agent and `tack taskforge batch ...` all
  read the same batches (`/api/tack/taskforge`); see
  `docs/specs/normalization.md`.
- All computation goes through `@tack/compute` (molq, to `cluster` of the
  configuration, else molq's `default_cluster`). Each job brings its image, so
  the cluster must be one whose machines molq opens (`lifecycle`), and they must
  not mount the questions' storage: a blind round refuses to run where they do. Every job lands in its ledger and
  is carried in the item's session. Taskforge reads job state from that
  ledger and runs no molq itself; images also go through the compute service
  (`molq image`, with the program the cluster names). The plugin names no platform
  (`npm run lint:taskforge`).
- Compute jobs never contain Tack: a blind round is the task image plus the
  official agent CLI (`codex exec` / `claude -p`), the statement and
  `environment/`; grading runs `tests/test.sh` in a separate job.

## Tools

| Tool | Part | What |
|---|---|---|
| `taskforge_intake` | author | Stage01: snapshot the request's materials, brief, skillbank; record the environment check |
| `taskforge_research` | author | live inquiry of the brief, author, experience and difficulty stages (append-only, chained) |
| `taskforge_brief` / `taskforge_author` | author | Stage02 design brief; Stage03 initial package, published to `artifacts/<question_id>/v1/problems` |
| `taskforge_experience` / `taskforge_reconstruct` | author | Stage06 why a round was solved; Stage07 the next revision vN+1 |
| `taskforge_publish` | author | Stage08 freeze (author-only) or publication, delivered to an output directory |
| `taskforge_compute` / `taskforge_image` | author | computations as molq jobs (shards, results dir; a notice when they end); images through `molq image` |
| `taskforge_decide` | author | a decision only the user or operator can make, with options and a recommendation |
| `taskforge_solve` | solve | Stage04 execution service: readiness receipt, blind and oracle rounds as jobs, status, regrade |
| `taskforge_blind` | grade | Stage04 records: receipt, round results, routing decisions, review resolution |
| `taskforge_atif` | grade | every trajectory to ATIF with Harbor's converters and validator (`atif/`) |

A task is the flow's directory (`docs/specs/question-flow/`): `inputs/`,
`skillbank/`, `artifacts/<question_id>/vN/{problems,trace,changelog}`; the
service keeps rounds under `trace/validation/service/`. Beside them:
`decisions.jsonl`, `records/` (controller sessions), `atif/`.

## Validation plans

Set `validation` on each Stage01 request. New tasks default to
`{"mode":"calibration","max_blind_rounds":3,"analysis_threshold":0.6}`.
The watcher runs one blind attempt at a time and rotates through
`validation.models`, falling back to the researcher and then the configured
solver. A score strictly above the threshold stops the run at
`needs_analysis`. Otherwise the last round routes to `blind_resisted`.

For a fixed sample evaluation use a distinct model list on one Tack harness.
This example collects six trajectories. Two solver/verifier pairs can be
in flight at once. Even full marks on the first attempt leave the rest
of the plan intact.

```json
{
  "validation": {
    "mode": "evaluation",
    "models": ["model-a", "model-b"],
    "attempts_per_model": 3,
    "concurrency": 2,
    "max_trials": 30,
    "max_blind_trials": 8,
    "max_core_seconds": 36000,
    "max_versions": 3
  }
}
```

- Calibration uses `max_blind_rounds`. Evaluation uses `attempts_per_model`
  (default 1) and `concurrency` (default 2, maximum 16), up to 200 blind
  attempts per revision. The example shows the default cumulative budgets.
  The reservation is CPUs times solver plus verifier time limits. It excludes
  scheduling, setup, image builds, author research and model token costs.
- In `author-and-validate`, start with the smallest scientifically useful
  inputs. Build the private `build/Dockerfile` via `taskforge_image build`
  and use the returned immutable image in `task.toml`. Keep secrets out of
  the build file. Tack checks the build receipt, then runs an empty submission
  (must score 0), `solution/baseline.sh` (at most 0.4) and
  `solution/solve.sh` (at least 0.8 on each of `repeats`, default 3).
  Controls use the task image and separate verifier. The baseline and
  reference caps default to 60 and 180 seconds (`baseline_timeout_sec`,
  `reference_timeout_sec`), bounded by the agent timeout.
  `validate-only` skips these controls unless `repeats` is set.
  `author-only` uses Stage08 freeze without validation.
- After Stage03, use `taskforge_blind prepare`, `taskforge_solve ready`,
  `taskforge_blind service-ready` with the receipt, then `taskforge_solve run`.
  The watcher advances the plan, writes Stage04 records and notifies the
  controller. After all declared scales fail, review the result as a
  validation fault and revise through Stages 06–07. A platform or grading
  failure pauses work as `repair_execution`, and the notice says which it was.
  After a platform failure, repair it and repeat `run`: it fills only missing
  slots. When a verifier never ran, the sealed submission waits and `run` only
  grades it, for one more trial. When the grader itself is defective, correct
  the tests and use `regrade` (below); `run` would solve the slot again with
  the same tests.
  Failed jobs consume budget. A valid timeout score counts as a sample.
  The reward file is the grade whatever `test.sh` exits with. A grader that
  times out or leaves no valid reward is a grading failure, never a 0.
  When the budgets cannot cover what is left, the plan ends as
  `budget_exhausted`. That route, `repair_execution` and `calibration_failed`
  accept `needs_review` with `validation_fault: true`, which leads to Stage06.
  A `validation` key Tack does not know is refused at Stage01.
  Tasks created before validation plans retain the manual service.
- Review the actual submissions and use `taskforge_blind decide` with the
  reported route. A complete evaluation uses `evaluation_complete`.
  For planned `blind_resisted` and `evaluation_complete`, include a
  `quality_review` object in the decision or review resolution. Supply
  nonempty `reviewer`, `science`, `feasibility`, `difficulty`, `analysis`
  and the `evidence_id` from the completion notice or terminal run result.
  Publication rechecks the evaluation file digest and requires at least
  one finished, nonempty submission. Older reports lacking submission
  evidence need fresh validation before a new publication.
  Run `taskforge_atif` before Stage08 publication. The delivery includes
  `evaluation.json` and `trajectories/model-NNN-name/attempt-NNN/` with
  validated ATIF, a result and the sealed submission for every scored slot. Only a finished, nonempty submission with full
  marks (0.999 or more, for graders that add weights) counts toward pass rate and pass@k. The latter uses sampling without
  replacement and is withheld for incomplete model samples. Raw service
  workspaces stay in the task. Result files carry matching `score` and
  `reward` fields, task and trial names, and timestamps from solver dispatch
  through verifier settlement. The portable scoring examples are in
  `tests/fixtures/research-loop-v2.json`. The delivery includes author evidence and
  private grading data. Solvers receive only the public mounts.


### Minimum input scale and verifier repair

For tasks with controls, the first `taskforge_solve run` can supply `scales`.
Use one to four entries with strictly increasing positive integers. The first
directory must match the published `environment/inputs`. Later directories
are private snapshots until selected. Each must implement the same scientific
task, input schema and units. The author is responsible for checking that.
The host checks uniqueness and content hashes, tries the declared order, and
stops at the first size passing all controls. No solver sees unselected data.
A platform failure pauses the plan. Every prior control still costs budget.

```json
{"action":"run","task_dir":"./task","scales":[
  {"scale":5,"inputs":"./task/artifacts/q1/v1/problems/environment/inputs"},
  {"scale":10,"inputs":"./work/inputs-10"}
]}
```

To fix grading, keep the published package intact. Copy its tests directory,
correct it separately and keep test.sh executable. Run `taskforge_solve status`
for the current evidence_id. Use the following shape with actual review data.

```json
{"action":"regrade","task_dir":"./task","repair":{
  "tests":"./work/corrected-tests","evidence_id":"<current digest>",
  "reviewer":"<reviewer>","reason":"<grading defect>"
}}
```

The plan snapshots the previous package, service records, reviews and any
previous ATIF under `work/validation-archive` (`tack tidy` removes it 30 days
after delivery). The scientific version stays
fixed. The replacement changes tests only. Each sealed control and eligible
blind submission is graded in order, including recoverable grader failures.
An earlier duplicate failure never becomes an extra sample. A regrade reserves
one trial and the verifier CPU budget per eligible submission up front, with
no additional blind attempts. If an early stop disappears, inspect the
`continue_blind` notice and explicitly run the plan for missing slots.
Review the new evidence and re-export ATIF. Delivered revisions and older
records missing artifact hashes are ineligible. Reviewers must check that a
repair preserves the scientific target and the validity of past submissions.


### Quality checks and inverse-design claims

Stage01 verifies the files of each bound skill snapshot on intake, resume
and publication. A versioned bundle includes a MANIFEST.json with the task
type, a unique bundle_id, a vN revision, the skill entrypoint and a SHA-256
for each file. Legacy snapshots of individual guidance files remain valid.
The internal delivery includes a copy under trace/skillbank.

For a package collecting `outputs/submission.json`, put 2–8 private fixtures
in `solution/verifier-cases.json`. Use the array in the verifier_cases field of
`tests/fixtures/quality-v1.json` as a format example. Give each case a unique
name, a nonempty answer object, min_score and max_score. Include a zero-credit
negative and a positive worth at least 0.8. The bounds are inclusive. Omitted
fixtures retain the original protocol. Choose fixtures valid across all
declared scales. Each fixture uses one trial and one isolated verifier job,
without a solver. A failure prevents blind dispatch at that scale. Regrading
reuses the original fixture answers and bounds.

For inverse-synthesis, the execution service runs blind attempts sequentially.
A finished solver may submit outputs/submission.json selecting impossibility,
a nonempty UTF-8 outputs/impossibility.md and optional evidence/ files.
The grader writes -1 and a grade.json with score -1 and status
impossibility_submitted in the verifier output directory. The declaration,
body and attachments must fit in 1 MiB with at most 64 attachments.
This pauses the plan and archives the evidence separately. An incomplete
receipt is a grading failure. An accepted receipt has no statistical score.

Use `taskforge_blind decide` with action needs_review and no validation fault.
Pass the resulting evidence_id to a separate reviewer. Record their conclusion
with `taskforge_blind adjudicate` (or `tack taskforge flow blind adjudicate
--task-dir … --review …`) and a review JSON file containing reviewer,
evidence_id, rationale and decision (upheld, dismissed or inconclusive).
The operator must establish independence. The program rejects a reviewer
matching the model name and stale evidence. Neither resolution nor regrade
can turn a claim into a numerical grade. The revision stays closed.

## Configuration

`~/.tack/taskforge.json` (or `$TACK_TASKFORGE_CONFIG`, or the plugin's
`settings`): the jobs' environment (proxy), the default image, the
solver (harness, model, provider base URL and key variable, key files, CLI
binaries staged into jobs, CA file) and the Harbor Python for ATIF. The threshold
of a task is `validation.analysis_threshold` of its request. See `src/shared/config.ts`. The cluster, its
limits, the image preparer and the credentials are molq's.

Model accounts: `controllerAccount` (the batch controller session) and
`solver.account` (blind solver jobs) each name one account — a wagent account
(`{"wagent": "<account id>"}`: endpoint from wagent's registry, token from its
private credentials file; a subscription account means the CLI's own login) or
an explicit one (`{"endpoints": {"codex": "…/v1", "claude-code": "…"},
"tokenFile": "…", "gateway": true}`). Tack does not choose or rotate accounts:
switch by editing the config. Solver jobs read it at every submission; the
batch runner watches it and moves the controller session to the new account at
its next turn boundary, resuming the same conversation. On a quota failure the
item stops (`needs-user`) until the account is switched.

## Running

```bash
tack taskforge batch run manifest.json        # starts it in tack web (started when none answers)
tack taskforge batch status [<batch dir>]
tack taskforge batch reply <batch dir> <item> "text" [--decision d1]
tack taskforge batch cancel <batch dir> <item>
tack taskforge batch stop <batch dir>
tack taskforge task status <task dir>
tack taskforge atif <task dir>
tack taskforge pack <task dir>               # optional, after review and ATIF export. Requires zip. Writes atif/vN/trajectories.zip (64 MiB uncompressed limit).
```

A manifest names the batch directory, the concurrency, the controller harness
and model, the policy (`autoAccept`: answer each decision request with the
agent's own recommendation), and the items. An item is a Stage01 request (the
`taskforge_intake prepare` object, or a path to its JSON file), an optional goal and
an optional delivery directory (default `<batch dir>/delivery/<id>`). A
request without a `task_id` gets a UUID derived from the batch name and item
id (stable across restarts); its `artifact_root` is set by the runner (below):

```json
{
  "name": "lj", "dir": "/data/batches/lj", "concurrency": 2,
  "controller": { "harness": "codex", "model": "gpt-5.5" },
  "policy": { "autoAccept": true },
  "items": [{ "id": "lj-13", "request": {
    "schema_version": 1,
    "materials": ["/data/papers/lj13.pdf"],
    "execution": { "mode": "author-and-validate", "question_type": "optimization" },
    "validation": { "max_blind_rounds": 3 },
    "skillbank": ["/data/skills/optimization"] } }]
}
```

The runner runs Stage01 prepare itself, then starts one controller session
per task. An item is done when Stage08 records `final_publication` or
`final_freeze` in `inputs/input-manifest.json`. The runner keeps `state.json`
and `events.jsonl` in the batch directory. `tack web` lists its batches in
`$TACK_HOME/taskforge/batches.json`. After a restart, with `resumeOnStart:
true`, it resumes every batch that was running, in the items' same sessions;
without it they wait to be run again. A reply to an unfinished item of a
batch that has ended reopens it.

`concurrency` counts open controller sessions. A turn that fails on the
service's side is retried after a growing wait, up to `maxRetries` (5) times in
a row; then the item is `failed`. An item that makes no progress after
`maxNudges` (3) reminders is `stalled`. Both close their session and give their
place to the next item, so the batch can end; a reply takes the item up again
in the same session. An item that waits for a person (`needs-user`: a decision,
an exhausted account, or an error in the runner itself, named in its note)
keeps its place. Cancelling an item stops its turn at once.

Cancelling an item or stopping a batch also stops the task: its jobs are
cancelled where molq can, its validation plan starts nothing more, and the task
keeps `stopped.json` until a person runs the batch again or replies to the
item. A job that ends all the same is still recorded. An item that is done
takes no reply. When the engine no longer has an item's conversation, the item
goes on in a new one from what is in its task directory.

One watcher in `tack web` follows the jobs of all running batches: it settles
each job once, submits one verifier per solved round, and hands each notice to
the session it is for. A job that waits for its turn in molq
is followed the same way.
`GET /api/tack/taskforge?waiting=1` returns only the ids of the sessions that
wait for a person.

Every item is also a run in molab's workspace format (`@tack/lab`), so molab's
workbench shows the batch. The workspace is the one enclosing the batch
directory, else the one enclosing the working directory, else the working
directory itself; no root is configured.

```
projects/taskforge/
  work/<batch>/<id>/<task_id>/     the flow's task directory, unchanged
  experiments/<batch>/
    runs/item=<id>/
      executions/eNN/              one controller session: status, journal, run.log
      knowledges/                  design-brief.md (Note), delivery.md (Report)
    assets/item-<id>--package-vN/  each published package
```

The task directory is in the project's `work/` (molab's place for files
agents write) because a run directory holds only molab's own entries; the
attempt names it in `executor.task_dir`.

The attempt's journal lists the flow's stages and every oracle and blind
round with its status, read from the task's files after each turn. A
restarted runner seals the attempt it left open as `interrupted` and starts a
new one (`mode: resume`).

Tests: `tests/unit/taskforge*.test.ts`.

## Portable multi-file tasks

The standalone example in `tests/fixtures/terminal-v1` includes a Dockerfile, two public inputs, bilingual instructions, an independent verifier, a baseline, a reference solution and two private verifier cases. It needs no sibling checkout. Keep `solution/` and `tests/` out of blind jobs. For production controls, build with `taskforge_image` and pin the resulting digest in the task before binding the package and validation receipts.

Set top-level `submission_format = "terminal-v1"` in task.toml, workdir /app and a single artifact from /app/outputs to outputs. Declare CPU and memory limits, and set baseline_timeout_sec and reference_timeout_sec under [calibration]. The tighter of the package, agent and validation time limits applies. environment/probe.json declares Python 3.13, executable names including bash, and packages with name, module and version. Use a trusted image that includes the normal job utilities and declared dependencies.

The existing compute job checks the Linux guest before running the control or harness command. Its usage.json records the environment check time, executable paths, dependency versions, child CPU seconds and peak RSS in KiB. The RSS reading is the largest child peak, not aggregate memory across simultaneous processes. Scheduler limits remain in force. Missing measurements stop grading. An over-budget control fails calibration.

Use answer.files in solution/verifier-cases.json. The keys are basenames and the values are UTF-8 text, including any trailing newlines. Allow at most 32 regular files and 1 MiB of compact JSON. Names start with an ASCII letter or digit, contain at most 120 ASCII letters, digits, dots, hyphens or underscores and stay unique ignoring case. The verifier receives the actual files. Other formats continue to stage cases as outputs/submission.json.

Run `npx --no-install rstest run tests/unit/taskforge.test.ts -t "validates both terminal"` for the deterministic ledger test. On a Mac with Apple Container running, set `TACK_TEST_TERMINAL_CONTAINER=1` to have the test compute backend build the fixture Dockerfile and execute the actual job commands in offline guests. The test uses a scripted CLI response and a fixture ATIF converter. It does not use a model account or a registered compute target.

## Source citations

Stage01 indexes UTF-8 Markdown, text files and PDFs for new authoring tasks, including files in material directories. PDF extraction requires Poppler's pdftotext with a 90-second limit per document. Empty or unreadable supported sources stop preparation. Supply a text transcription for scanned pages. Validate-only tasks, old workspaces without a citation index and tasks containing only other material formats keep their existing workflow.

When citation_sources in the brief context is nonempty, QuestionDesignBrief.json needs a nonempty evidence array. Each entry names a source alias such as source-1.txt and gives a verbatim quote and a finding. The program derives locations separately, preserving the bytes covered by live review. It verifies the original material snapshot and extracted text at handoff and on delivery. A matching passage establishes provenance. Reviewers still decide whether it supports the claim.

The private trace includes citations.json, citation-index.json and source-text/. SHA-256 values separately cover original bytes and the text after UTF-8 BOM removal and LF normalization. Byte offsets are zero-based with an exclusive end. Lines and PDF pages start at one and include both ends. Page breaks are form feeds from pdftotext. Repeated quotations resolve to the first exact match. Expand the quote to disambiguate it. Keep source_materials/ and trace/ private.
