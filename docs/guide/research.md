# Research (Molab)

`tack web --profile research` works on research bound to one Molab scope.
Start `molab serve` at the node the work belongs to (a project, experiment or
run); that node is the scope, and molab refuses anything above it.

```sh
molab serve ~/lab/projects/polymer --port 8000   # the bound scope
MOLAB_URL=http://localhost:8000 tack web --profile research
```

New sessions start in the **Research** preset. `@tack/research` registers
plain Molab tools and nothing else; everything around them is DeepSeek
Harness's own:

| Need | Tool | Owner |
| --- | --- | --- |
| Read what exists (projects, experiments, workflows, recent/failed/running runs, assets, knowledge), each entry with the `molab:` ref the tools take; `query` searches knowledge; `section`, `offset`, `limit` page it | `molab_context` | `@tack/research` |
| Read a document and its structured fields by path, including long specs | `molab_read_knowledge` | `@tack/research` |
| List registered compute destinations | `molab_targets` | `@tack/research` |
| Check the status of one specific attempt | `molab_execution_status` | `@tack/research` |
| Preview a workflow without executing: waves, branches, declared runs (`source: stored` inspects saved IR and historical inventory) | `molab_dry_run` | `@tack/research` |
| Create an experiment or a run | `molab_create_experiment`, `molab_create_run` | `@tack/research` |
| Start one attempt of a run (after its workflow dry-runs cleanly) | `molab_start_execution` | `@tack/research` |
| Cancel an attempt | `molab_cancel_execution` | `@tack/research` |
| Read an attempt's results, assets, evidence and logs, paged | `molab_read_outputs` | `@tack/research` |
| Write a `Goal`, `Plan`, `Roadmap`, `Todo`, `Milestone`, `Decision` or other knowledge document with its sources; the same name under the same host rewrites it in place | `molab_write_knowledge` | `@tack/research` |
| Delete a document written in error (molab's history keeps it) | `molab_delete_knowledge` | `@tack/research` |
| Ask the person a question | `ask_user_question` | DSH |
| Hand work to a worker | `subagent`, `subagent_claude_code`, `subagent_codex` | DSH, `@tack/codex` |
| Come back when compute should be done | `schedule_create` | DSH |
| Look at a chart during the session | `molplot_chart`, `molplot_serve` | `@tack/molplot` |

**From spec to evaluation.** Paste a spec or point Research at a readable
file. It saves the requirements as a Goal, surveys the workspace and
available literature, designs the Plan and records the Roadmap, Todo and
acceptance Milestones. For example, ask it to “Read spec.md, propose a
baseline and training plan, estimate GPU hours including evaluation and
retries, and ask me to confirm the budget before submitting jobs.”

**Budget and compute.** Research asks for the plan, target, budget,
concurrency and deadline together. The lead records your answer in the
Plan and maintains one Decision with status `open` until confirmed, then
`made`. Its first line is JSON. This example reserves 15 of 120 GPU-minutes
for a pilot.

```json
{"target":"cluster","unit":"GPU-minutes","limit":120,"reservations":[{"key":"pilot-1","run":"molab:experiment/E1/run/R1","amount":15}]}
```

The Research preset and research-run require `budgetPath`, `requestKey`
and an explicit registered `target` on `molab_start_execution`. The tool
checks the Decision status, target, run, unique keys and total reserved
units before dry-running the workflow and submitting through Molab.
Reuse the same key on the same run to recover a lost response. Each new
attempt needs its own reservation. Keep prior reservations in the document.

One lead owns these writes. The Decision is editable by the agent. The
tool checks the recorded amounts and relies on the agent for user consent,
resource estimates, concurrency and deadlines. Actual quotas and time
limits belong to the compute platform. The HTTP API uses target defaults.
If the requested GPU or time limit cannot be verified, Research should
pause before submission. Registration and a queued job do not establish
that resources have been allocated.

**Acceptance.** Research pilots before training and checks the checkpoint
and held-out results against previously recorded criteria. Numeric checks
use `molab knowledge evaluate` in the matching workspace with registered
output assets. Missing evidence leaves the check open. Research updates
the plan and outstanding work, then reports results against the criteria,
costs and unresolved issues. The agent drives these steps from session
instructions. To resume in a fresh session, point it at the saved Goal.

**Each execution belongs to its session.** `@tack/research` watches each
successful `molab_start_execution` and keeps
the execution in a ledger in `tack web`. It carries the execution as a
`research` background job of the session that started it, and follows it in
molab until it ends. The Jobs control lists the execution, `job_wait`
follows it, the session is told when it ends, and opening the session opens
the **Research** tab. An execution that ran on the molab host (target
`local`) rather than through molq says so in its job output.

**The Research canvas.** Research sits beside the chat: every session of a
research host opens the **Research** tab in its right sidebar, which is one
canvas. Zoomed out it is the project's knowledge graph: plans, the
runs they started, the findings drawn from those runs and the reports that
cite them, top to bottom, with `@contradicts` edges dashed red. Each run
carries a strip with one segment per task of its journal. Clicking a node
moves only the camera: the node unfolds in place into a small card (a run's
tasks and the documents that cite it; a document's opening and its links),
its neighbours still in sight. The card's expand button grows it into the full
view: the run's journal (each task, the selected task's outputs, `run.log`,
stdout, stderr and assets) or the document's whole text. Esc or the back
button steps out one level at a time; the breadcrumb, the minimap or the fit
button returns to the overview. The wheel or a pinch zooms continuously,
unfolds the nearest node past 150% and walks card ↔ full view when zoomed in. The
runs of the session, and runs still going, are on the canvas even before a
document cites them. The full-screen button in Research's header gives the
canvas the whole window except the session list, with the session's
conversation at its foot: a few recent turns and the message box. Picking
another session keeps it full screen; "Back beside the chat" returns it to
the sidebar. Research's compute
belongs on the registered cluster: register a molab target that points at
molq's `lavas` cluster and name it in `target`.

**Waiting on compute.** The Research preset mounts DSH's schedule tools: after
starting an attempt the agent schedules its own check, and the web host's
schedule service delivers it back to the same session, across restarts. Tack
polls nothing and writes no wait record.

**Records.** A knowledge document's sources are `molab:` refs (an execution is
cited as its run), URLs or DOIs, and workspace files; other knowledge document
paths become `cites` edges. A `Report` or `Finding` cites at least one
`molab:` ref, its body is Markdown molab renders (no HTML page), and nothing
links a page served from this machine: the MolPlot pages are for looking
during the session. `molplot_chart` also keeps each chart (its page and its
Vega-Lite spec) as an asset of the session's workspace,
`projects/molplot/assets/<title>`, and returns its `molab:asset/<id>`, which a
report cites.

**Notes in force.** A persona that writes `{{molab_active_notes}}` gets the
served scope's Notes whose `fields.status` is `active` (molab's default
lifecycle status): each one's name, path and body, or `none`. They are read
from molab (`GET /api/knowledge?status=active`, then each body) once, when
the session starts. A writer that wants review first proposes a Note under
another status, `proposed`; a person sets it to `active`. A persona that does
not write the variable reads nothing.

`tack run --profile research-run` mounts the same tools and persona on the
headless stack. It can submit a budgeted attempt, but has no schedule
service. It returns questions or attempt references for follow-up.
Use the web profile for scheduled checks.

`MOLAB_TOKEN` carries a bearer token when molab runs with `--auth`. The
`tack-research` row config sets `molab.url`, `molab.tokenEnv` and
`createdBy` (the author recorded on molab writes). `MOLPLOT_PYTHON` selects
the MolPlot interpreter; `doctor` checks that the viewer tools register.
