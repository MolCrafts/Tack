# Stage 01 contract

Requests record validation.workflow, analysis_threshold, hint_enabled and
user-specified blind execution limits explicitly. All question types use research-loop-v2;
Hint is disabled. Skills provide scientific guidance rather than selecting routing.

## Request

The CLI accepts one JSON object with `schema_version: 1`:

```json
{
  "schema_version": 1,
  "artifact_root": "/path/to/task-runs",
  "materials": ["/path/to/paper-or-directory"],
  "brief": {"mode": "provided|agent|system", "path": "..."},
  "execution": {
    "mode": "author-only|author-and-validate|validate-only",
    "question_type": "method-selection",
    "profile": "default"
  },
  "validation": {
    "workflow": "research-loop-v2",
    "analysis_threshold": 0.6,
    "hint_enabled": false,
    "max_blind_rounds": 3
  },
  "researcher": {
    "harness": "codex",
    "model": "agent-confirmed-model-id",
    "model_env": "LLM_ALIYUN_DEEPSEEK",
    "model_source": "aliyun",
    "api_key_env": "LLM_ALIYUN_API_KEY",
    "base_url_env": "LLM_ALIYUN_BASE_URL",
    "timeout_sec": 7200
  },
  "skillbank": ["/path/to/bound/SKILL.md"],
  "source_package": "/path/to/hub-package"
}
```

`researcher.model` is an opaque model identifier supplied by the Agent after
checking the selected runtime and environment. The pipeline must not infer a
model name from this example or substitute a project default. The
`LLM_ALIYUN_DEEPSEEK` environment value is the authority for an Aliyun
DeepSeek route.

Scores strictly above analysis_threshold enter Stage06; lower scores continue to
max_blind_rounds and then scientific review. Defaults are threshold0.6, three blind
rounds and five author review cycles. Explicit configured values are preserved.
Only research-loop-v2 is supported; the protocol does not infer behavior from type.

`brief.path` is required only for `provided`. `source_package` is required
only for `validate-only`. `profile` defaults to `default`; it selects a
variant of a question-type Skill when one exists. `question_id` and `task_id`
are optional. The former follows the existing Snowflake/safe-path
rule; the latter is a UUID.

## Output

`prepare` creates a task directory and these paths:

```text
inputs/materials/
inputs/brief/
inputs/source-package/       # validate-only only
inputs/question-config.json
skillbank/manifest.json
artifacts/<question-id>/v1/problems/
artifacts/<question-id>/v1/trace/
artifacts/<question-id>/v1/changelog/
```

The agent then supplies an environment JSON. `finalize` writes
`inputs/environment-config.json`. Only when the JSON contains
`"ready": true` does it write `inputs/input-manifest.json` with
`"status": "ready"`.

The stage does not copy an external Hub package into `artifacts/`, does not
require that package to use the local artifact layout, and does not create a
separate `result.json` or `events.jsonl`.

All input snapshots remain editable. Running `prepare` again refreshes the
snapshots, removes the previous readiness manifest, and retains the existing
`task_id` and `question_id` for the task directory.

Authoring methods belong to the main agent. Legacy Oracle/review-limit fields are records only; no implicit Oracle requirement or authoring count cap is introduced.
