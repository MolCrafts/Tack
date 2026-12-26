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

Blind routing: a valid score strictly above the task threshold → `needs_analysis`;
all required rounds at or below → `blind_resisted` (then the whole-question
review); a model/sandbox fault is a `platform_failure` (no score, no round used);
an ungradable round → `needs_review`.

## Configuration

`~/.tack/taskforge.json` (or `$TACK_TASKFORGE_CONFIG`, or the plugin's
`settings`): the jobs' environment (proxy), the default image, the
solver (harness, model, provider base URL and key variable, key files, CLI
binaries staged into jobs, CA file), the Harbor Python for ATIF, and the blind
threshold. See `src/shared/config.ts`. The cluster, its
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
without it they wait to be run again. A reply to a batch that has finished
reopens it.

`concurrency` counts open controller sessions. A turn that fails on the
service's side is retried after a growing wait, up to `maxRetries` (5) times in
a row; then the item is `failed`. An item that makes no progress after
`maxNudges` (3) reminders is `stalled`. Both close their session and give their
place to the next item, so the batch can end; a reply takes the item up again
in the same session. An item that waits for a person (`needs-user`: a decision,
an exhausted account, or an error in the runner itself, named in its note)
keeps its place. Cancelling an item stops its turn at once.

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
      knowledges/                  design-brief.md (Plan), delivery.md (Report)
    assets/item-<id>--package-vN/  each published package
```

The task directory is in the project's `work/` (molab's place for files
agents write) because a run directory holds only molab's own entries; the
attempt names it in `executor.task_dir`.

The attempt's journal lists the flow's stages and every oracle and blind
round with its status, read from the task's files after each turn. A
restarted runner seals the attempt it left open as `interrupted` and starts a
new one (`mode: resume`).

Tests: `tests/unit/taskforge.test.ts`.
