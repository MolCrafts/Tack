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
| Write a `Goal`, `Roadmap`, `Todo`, `Milestone`, `Decision` or other knowledge document with its sources; the same name under the same host rewrites it in place | `molab_write_knowledge` | `@tack/research` |
| Create a `Plan`, read its segments, append the next one (never rewritten) | `lab_plan_create`, `lab_plan_read`, `lab_plan_append`, `lab_plan_list` | `@tack/lab` |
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

<a id="plans"></a>**Plans grow; they are not rewritten.** A Plan states the question, the
scope and the constraints of the work. Research creates it once with
`lab_plan_create`. When the work moves on (a new phase, a changed scope or
constraint), it appends the next segment with `lab_plan_append`.

- Earlier segments and the frontmatter stay byte for byte.
- The sources of a new segment join the relations list at the end.
- Each segment starts with an invisible marker,
  `<!-- tack:plan-segment n=2 at=… by=… session=… -->`, followed by its
  `## <title>`.
- An append names the revision it read (`base`, from `lab_plan_read`). If
  another writer appended in between, the append is refused with the
  current Plan, so nothing is overwritten.
- The Research canvas shows a segmented Plan with its newest segment open
  and the earlier ones folded.

`@tack/lab` writes the file into the molab workspace that encloses the
session's directory. It writes the files directly, as it does runs and
assets, so the session's directory must be inside that workspace (for
example `~/lab/projects/polymer`). `molab_write_knowledge` refuses a Plan.

The same operations are available outside a conversation:

```sh
tack lab plan ls
tack lab plan show tg-plan --json
tack lab plan append tg-plan --title "Phase II: cooling rates" --body-file next.md --base <revision>
```

`--host` names the folder, relative to the workspace root. Without it, the
Plan goes to the deepest project, experiment or run that contains the
current directory. Other agents reach the same operations with
`tack mcp serve` ([Drive Tack from another agent](attach.md)).

**Budget and compute.** Research asks for the plan, target, budget,
concurrency and deadline together. The lead appends your answer to the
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
successful `molab_start_execution` and keeps the execution in a ledger (DSH
storage domain `research_executions`, one file per execution in
`$TACK_HOME/storages/research_executions/`): every unfinished one and the
last 2,000 finished ones, each under molab's own ids. `tack web` carries the
execution as a `research` background job of the session that started it, and
follows it in molab until it ends. The Jobs control lists the execution,
`job_wait` follows it, the session is told when it ends, and opening the
session opens the **Research** tab. One that molab no longer knows, because
it was deleted or because `molab serve` now serves another scope, ends there
as `lost`; it may still be running in the scope it was started in. An
execution that ran on the molab host (target `local`) rather than through
molq says so in its job output.

**The Research canvas.** Choose **Research** under the new session composer or
in the pane’s **New tab** menu to open it beside the conversation. The canvas includes knowledge
documents, the runs they cite, live runs and runs started in the session.
Filter by **run** to include completed runs without citations. Drag to pan, use the wheel or
pinch to zoom, and use Fit or the minimap to frame the graph again.

Sources appear above the documents that cite them. Hover over a chip to
trace its sources through the graph. The fill shows progress, including
milestones met for a goal, roadmap or plan.
The legend explains the colours. Below 60% the canvas shows compact chips.
From 60% through 140% nodes include a short description. Above 140% cards
show a longer preview and link labels.

Click a document to read it alongside its links. Click a run to select it,
then double-click or choose **Open** from the context menu to see molab’s
run page beside the graph. Use **Expand** to move the selected view and
attempt into a pane tab. Opening a run in full screen goes straight to
a tab. Close the tab to return to the canvas.

The side panel offers **Overview**, **Figures**, **Logs** and **Assets**.
Use **More views** for the other run views. Tack serves the page and its
read requests under `/molab/` using the server’s `MOLAB_URL` and
`MOLAB_TOKEN`. **Open in molab** opens the full app in another browser
tab, where you may need to sign in.

Right-click a document or run to copy its reference or choose **Quote in
chat**. The quote is inserted on its own line in the unsent draft.

Research's compute
belongs on a molq cluster: register a molab target that points at it and name
that in `target`.

**Waiting on compute.** The Research preset mounts DSH's schedule tools: after
starting an attempt the agent schedules its own check, and the web host's
schedule service delivers it back to the same session, across restarts. Beside
that, `tack web` asks molab about the unfinished executions of its ledger every
30 seconds (`pollMs` of the `tack-research` row), which is how the background
job ends and the session hears of it.

**Records.** A knowledge document's sources are `molab:` refs (an execution is
cited as its run), URLs or DOIs, and workspace files; other knowledge document
paths become `cites` edges. A `Report` or `Finding` cites at least one
`molab:` ref, its body is Markdown molab renders (no HTML page), and nothing
links a page served from this machine: the MolPlot pages are for looking
during the session. `molplot_chart` also keeps each chart (its page and its
Vega-Lite spec) as an asset of the session's workspace,
`projects/molplot/assets/<title>`, and returns its `molab:asset/<id>`, which a
report cites; when it could not be kept, the tool says why. The same title
replaces the chart. A directory whose `index.md` is the project's own file is
never made a workspace.

**Notes in force.** A persona that writes `{{molab_active_notes}}` gets the
served scope's Notes whose `fields.status` is `active` (molab's default
lifecycle status): each one's name, path and body, or `none`. They are read
from molab (`GET /api/knowledge?status=active`, then each body) once, when
the session starts. A writer that wants review first proposes a Note under
another status, `proposed`; a person sets it to `active`. A persona that does
not write the variable reads nothing.

`tack run --profile research-run` mounts the same tools and persona on the
headless stack. It can submit a budgeted attempt, but has no schedule
service. It returns questions or attempt references for follow-up. What it
started is in the same ledger, and `tack web` follows it from its next start.
Use the web profile for scheduled checks.

`MOLAB_TOKEN` carries a bearer token when molab runs with `--auth`. The
`tack-research` row config sets `molab.url`, `molab.tokenEnv` and
`createdBy` (the author recorded on molab writes). `MOLPLOT_PYTHON` selects
the MolPlot interpreter; `doctor` checks that the viewer tools register.
