# @tack/question

One Tack plugin with three parts — **author**, **solve**, **grade** — that turns
research materials into a validated research question delivered as a Harbor
task (schema 1.3). Design: `docs/specs/question-plugins.md`.

- Runs on the Tack host (`@tack/harness`) through DSH's plugin system (cordis):
  it registers tools (`ctx.tools`), instructions (`ctx.instructions`) and the
  `answerer` role (`ctx.roles`), and uses `ctx.harness` for headless solver
  launches and notices to live sessions. The controller can be any Tack
  harness (Codex, Claude Code).
- All computation goes through molq (`molq job …`, `molq-image …`) to one
  configured cluster. The plugin names no platform (`npm run lint:q1`).
- Compute jobs never contain Tack: a blind round is the task image plus the
  official agent CLI (`codex exec` / `claude -p`), the statement and
  `environment/`; grading runs `tests/test.sh` in a separate job.

## Tools

| Tool | Part | What |
|---|---|---|
| `q_task` | author | status, checkpoint, finish |
| `q_inquiry` | author | live research record: ask → answer (verbatim, from the persistent answerer) → review → finish; append-only, chained |
| `q_compute` | author | computations as molq jobs (shards, results dir); a notice when they end |
| `q_image` | author | build / plan / resolve images through molq's image preparer |
| `q_package` | author | Harbor package versions: new_version, check, freeze, reopen, list |
| `q_decide` | author | a decision request with options and a recommendation |
| `q_blind` | solve | oracle calibration and blind rounds (parallel), status, regrade |
| `q_review` | grade | reviews with fixed questions: package, blind_process, whole_question, success, reconstruction |
| `q_atif` | grade | every trajectory to ATIF with Harbor's converters and validator |

Blind routing: a valid score strictly above the task threshold → `needs_analysis`;
all required rounds at or below → `blind_resisted` (then the whole-question
review); a model/sandbox fault is a `platform_failure` (no score, no round used);
an ungradable round → `needs_review`.

## Configuration

`~/.tack/question.json` (or `$TACK_QUESTION_CONFIG`, or the plugin's
`settings`): molq CLIs and cluster, the image preparer, files with molq's own
process variables, the jobs' environment (proxy), the default image, the
solver (harness, model, provider base URL and key variable, key files, CLI
binaries staged into jobs, CA file), the Harbor Python for ATIF, and the blind
threshold. See `src/shared/config.ts`.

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
tack-question batch run manifest.json        # one host, many materials, concurrently
tack-question batch status <batch dir>
tack-question batch reply <batch dir> <item> "text" [--decision d1]
tack-question task status <task dir>
tack-question atif <task dir>
```

A manifest names the batch directory, the concurrency, the controller harness
and model, the policy (`autoAccept`: answer each decision request with the
agent's own recommendation), and the items (task directory, materials, outline,
scope `author` | `author-and-validate`, blind rounds / time limit / threshold).
The runner keeps `state.json` and `events.jsonl` in the batch directory and
resumes every unfinished session after a restart.

Checks: `node scripts/question-e2e.ts` (cluster, no model: package → freeze →
oracle calibration → verifier → verdict, plus one computation),
`node scripts/harness-smoke.ts` (both harnesses, real models), and
`tests/unit/question.test.ts`.
