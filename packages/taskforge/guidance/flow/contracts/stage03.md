# Stage 03 contract: initial question package

Stage 03 consumes a ready Stage 01 task and the two Brief files published by
Stage 02. The Agent first reads the stage-owned Skill under
`taskforge_author/skill/`, including the common question-statement and package
contracts. It then reads the Brief, materials and bound question-type Skill,
and conducts [live inquiry](live-inquiry.md) while writing the complete candidate inside the task.
New tasks require the real Brief inquiry before this stage; each question is issued before investigation and each answer is reviewed before follow-up.
The Agent chooses questions and follow-up counts. Final review binds the actual package before handoff.

The public `instruction.md` must contain a standalone, source-grounded
`题目背景`/`Problem background` section generated in the same authoring pass as
the rest of the question. It explains the research context and method space,
but cannot contain a recommendation, answer mapping, solver steps or hidden
grader labels. Difficulty revisions may expand this section with scientifically
meaningful conditions supported by the materials; verbosity alone is not a
difficulty change.

## Agent handoff

```bash
taskforge_author action=prepare /path/to/task
```

This writes `inputs/author/agent-context.json`. The context gives the Agent
the Stage 03 Skill path and digest, both common contract paths and digests, the
Brief paths, material paths, opaque question-type Skill snapshot and the
destination that finalization will use. The destination is always:

```text
artifacts/<question-id>/v1/problems/
```

There are no difficulty subdirectories in this flow. Final publication emits
one canonical package and does not split it into difficulty variants.

## Initial package handoff

```bash
taskforge_author action=finalize \
  /path/to/task \
  --package-dir /path/to/agent-package
```

The package must contain these paths:

```text
instruction.md
task.toml
environment/
environment/resources.yaml
environment/resource.json
tests/
tests/test.sh
```

`solution/solve.sh` is optional; the main agent chooses whether reference solutions or reproduction are useful. The public resource guide follows [external-resources.md](external-resources.md).
It explains where real tools can be found, how to use them and relevant scientific
conditions; author-side installation or reproduction is not a general requirement.

These are existence and ordinary-file/directory checks, plus a JSON structure
check for `environment/resource.json`. Finalization copies
the complete tree, records its digest together with the Brief and Skill
digests, and keeps the task's single `status: "ready"` state.

Finalization performs a small runner-contract check on `task.toml`: schema
version, `[task].name`, `[environment]` workdir and non-latest image, Agent and
Verifier timeouts, separate verifier mode, and top-level artifacts. It does
not assess the scientific content of `instruction.md`, `resource.json`,
`resources.yaml`, the verifier, the reference
solution, or any scientific field. It does not decide whether the question is
correct, solvable, difficult, or ready for publication. If a validate-only
source package fails this check, the Agent repairs a copy outside
`inputs/source-package` and reruns `finalize`; the snapshot remains unchanged.
Stage 04 blind validation starts after that finalize call returns the
`ready` signal for the repaired package.

Authoring dialogue and review tools are optional, without method/order/count gates. Historical snapshots remain byte-bound; main-agent scientific judgment is required independently of structural ready.
