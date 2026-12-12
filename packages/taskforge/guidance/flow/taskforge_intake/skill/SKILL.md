---
name: question-environment-readiness
description: Agent-driven readiness check for stage 01.
---

# Environment readiness for stage 01

If the question type is undecided, unsuitable or new, first use
[question-type selection and co-design](../../skills/question-type-design/SKILL.md).
Explain the proposed question to the user and resolve the choice before preparing
the intake configuration. An undecided type is a supported starting point, not
a missing field the user must already know how to fill. Use the confirmed local
Skill version; this entry does not call SkillFoundry.

The agent owns the scientific and operational judgement. Confirm the materials,
question type, outline, artifact location, execution scope and time boundary.
Inspect the project, Skill source and dependencies required by that selected
mode. Do not claim a dependency is ready from a filename or an assumed default.

For every check, record the concrete observation and evidence path. If a
condition is missing, ambiguous or unavailable, explain the reason in plain
language and ask the user the smallest question that can resolve it. Do not
invent a substitute configuration and do not turn an external failure into a
scientific result.

For native `author-only` research, read the [native dialogue contract](../../contracts/native-dialogue.md).
Check that the host exposes native collaboration tools and that its full-history
fork contract inherits the parent model and reasoning effort without overrides.
Check task paths and write access. Follow the [preview policy](../../contracts/progress-page.md):
provide the preview entry and request opening before research; record unavailable
preview capabilities or unverified rendering and continue without waiting for user confirmation.
Record `model_policy` and `reasoning_effort_policy`
as `inherit-parent`, with `host tool contract` as their source. An actual model
identifier not exposed by the host remains unreported; subagent self-report is
not proof. This profile does not need an external model API or solver harness.

Check external model credentials, API routing, network and solver harness only
when the selected mode actually runs that external or blind-validation profile.
For that profile, obtain the model identifier from its actual runtime or declared
environment variable; preserve blind-context isolation. These checks do not
replace the native authoring inheritance check or justify an external fallback.

When the selected environment is usable, write an environment JSON file and
call the independent stage implementation. A native author-only example is:

```json
{
  "schema_version": 1,
  "ready": true,
  "checked_by": "agent",
  "checked_at": "2026-10-05T00:00:00Z",
  "checks": [
    {"name": "native_inheritance", "observation": "...", "evidence": ["..."]}
  ],
  "runtime": {
    "backend": "native-subagents",
    "model_policy": "inherit-parent",
    "reasoning_effort_policy": "inherit-parent",
    "policy_source": "host tool contract"
  }
}
```

Then run:

```bash
taskforge_intake action=finalize \
  \
  --environment-config <environment-json>
```

The code only normalizes this file and publishes
`inputs/input-manifest.json` with `status: "ready"`; it does not decide
whether a model, credential, network or scientific runtime is actually usable.
