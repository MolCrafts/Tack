# Spur

`@tack/spur`, on every profile except `supervise`, runs **spur**:
Tack's autonomous development loop. The loop itself runs in the `tack web`
process: it decides which item gets the next free place and writes down what is
finished, so a run that is cut off can be [carried on](#carrying-on). Every agent
it asks is a small run of its own on DeepSeek Harness's workflow engine
(`dsh-workflow-ptc`), on the run's provider: `codex` by default (`provider` in
the `tack-spur` row config), or another one that can answer in a schema.

Five kinds of agent take part, and each is started once and goes on in its own conversation:

| Agent | How many | What it does |
|---|---|---|
| Chief of staff | one, where the run has several `areas` | looks over the whole run, moves capacity, reports |
| Census | one a round | finds the work, what builds on what, and hands both to the leads |
| Lead | one for each area | hands an item to its worker, whole or in parts, answers the worker, approves the merge |
| Worker | one an item | all of the item, from the first look at the code to the repairs |
| Reviewer | one an item | wrote none of it; checks the branch and settles with the worker what is wrong |

Everything else is done by program: the branches and worktrees, the ledger, the
project's own checks, the merges and the clean-up. An item in one area is four or five
conversations.

Every run belongs to a session, wherever it starts:

- **From a terminal:** `tack spur run --args-file args.json --title "…" [--follow]`
  sends the run to `tack web`, which opens a new session titled after it in
  the current directory (`--workspace <dir>` for another, `--session <id>` to
  join one). If no `tack web` answers, the command starts one in the
  background (`$TACK_HOME/web/web.log`) and logs in with its launch link, as
  `tack agent login` would; `--no-start` refuses instead. `tack spur status
  <run> [--follow]` and `tack spur cancel <run>` follow and stop it.
- **From a conversation:** the tool `spur_run {args, provider}`. Under
  `tack web` the run is a background job of the calling session
  (`job_output`, `job_kill`; the session is told when it finishes); under
  `tack run` the tool waits for it, because a headless run ends with its turn.
- **From the browser:** choose **Spur** under the composer or in the pane's
  **New tab** menu. Start a run in the open conversation with JSON `args` and a worker provider.

Open the session of a run and its panel opens beside it. So several runs, also of
other plugins such as Hone, go on in one `tack web`: each has its session, and
the session list is where you go from one to the next.

The Spur panel begins with the agents at work, the speed gates that are met among
those measured, the target branch with its last complete suites, and the items
merged per hour. A target branch whose suites failed stands under that. Below, every item is a mark
at the stage it has reached; shape and color say whether it is at work, waits, is being
decided, is blocked or is merged, and the buttons at the top right pick one of these
out. In a narrow pane the stages run from top to bottom, at half width with the charts beside them, so that all of it stays on one screen. Click a stage for its items (**Queue** also
shows what waits for what) and an item for its speed gates, its steps and what it waits
for: a file another item is changing, a free agent, the merge or a decision.
**Concurrency** shows agents at work and items merged over time; a run that was carried
on counts from its first start. Beside it is what a merged item costs on average, step
by step, in agent time and in tokens (counted for `codex`), and how much agent time was
cut off or done again; point at a part, or use the arrow keys, for its value.
**Logs** shows agent outcomes, timing, narration and the return value.
**Stop…** offers to end the run after the current steps or to cancel it now, for a
live run Tack can cancel.
The run's session shows the same run as DSH's workflow node,
and receives the return value. The board is kept in
`$TACK_HOME/spur/board.json` (`persist`, on by default). It holds the last 20
runs of spur, and beside them the last 20 workflow scripts that models ran. A run that was
going when Tack stopped shows as interrupted. A board that cannot be saved, or a run
that cannot be recorded in the workspace, is reported once in Tack's log and does not stop the run.

The areas stand beside the states, each with how many of its items are merged. One opens what its
[lead](#leads) answers for: its items, and what it ruled, with the question where a worker asked one;
the marks of the other areas fade meanwhile. The rulings on one item are in the item. Above the swarm is the last
report of the [chief of staff](#chief), and behind it the earlier ones.

<a id="carrying-on"></a>
**Carrying a run on.** `tack spur resume <run>`, or **Resume Run** in the
panel, goes on with a run that was cancelled, was cut off by a restart, or ended
with items unfinished. It opens a new run in the same session, with the same args
and provider. `--agents <n>` changes how many agents work, `--provider <name>` who
they are. `--gpus <n>` sets molq's GPU budget again; without it, and without a
`compute.gpu_budget` in new args, that budget stays as it is. `--args-file <file>`
gives new args in place of the old ones: other rules, a wider goal, more rounds.
An option that a command does not use is refused.
To change a run that is going, end it with `tack spur cancel <run> --after-steps`
and carry it on: no new step starts, those under way have 15 minutes to answer, and
what takes longer is taken over from its worktree when the run goes on. A plain `cancel` breaks them off, and they are done again.

*By itself.* A run that nobody asked to end goes on without a command:

- when `tack web` was stopped, restarted or died: on its next start;
- when an error ended the run: after a minute.

A run you cancelled stays cancelled. One that finished no step in three starts in a
row waits for you, so that a broken setup is not tried forever. `resumeOnStart: false` in the `tack-spur` row config
turns all of this off.

Either way:

- *Nothing finished is done again.* Each answer is written to
  `$TACK_HOME/spur/journals/<run>.jsonl` as it arrives. An item's finished steps
  return their answers at once, and it goes on at the step that was cut off, on its
  branch and in its worktree. A run that had
  found how many agents the model service can serve goes on with that many.
- *A change of version* needs no wait: cancel, restart `tack web`, resume. Steps
  under way go on from what they left in their worktrees.
- *More work* for a run that is going: `tack spur add <run> --args-file f.json`
  with `{"items": [{"slug", "kind", "title", "acceptance"}]}`. An item the run had given up goes on from its kept branch when it is added again. A project takes
  one run at a time, in whichever of its directories the session is. A second one in another
  worktree of the same repository needs its own `target_branch` and `branch_prefix`.
- *A step that was cut off* goes on in the conversation of the agent that was at it, with
  what that agent had read and tried (on `codex`, which keeps the conversation). Where that
  does not open, once it gave no answer, and on other providers a new agent takes the step and is told to look
  first at what the last one left.
- *Nothing is merged twice.* The loop asks git whether the target branch already
  holds a branch, and whether that merge was reverted. A merge or a revert that was cut off
  before it was written down is found this way, and still tested.

Runs from before journals existed cannot be carried on: start a new one, and its
census follows the ledger.

Runs are written to the session's workspace in molab's format (the
molab workspace enclosing the working directory, else the DSH workspace
containing it, unless that has an `index.md` of its own), so it outlives the process and molab's workbench shows it:
`projects/spur/experiments/spur/runs/…/executions/eNN/` with its
status, one journal task per phase and per `agent()` call, the log lines in
`run.log` and the return value in `out/result.json`.

## What happens to an item

**`spur`** develops a code base without supervision, against a reference
implementation where `oracle` names one. There are no waves: many items are written at the same
time, and a free place takes the next one at once (see [Many agents at once](#many-agents)).

1. **Start**, by program: the target branch, the ledger, and for each of `backends` (default cpu, cuda, hip, metal, sycl)
   where it can run. With molq that is its cluster (`remote`): nothing is built, tested, timed or
   probed on this host, CPU included, unless `compute.local` is `true`. Then a
   backend with a device here runs here (`local`), and one with only its toolchain is compiled (`build-only`).
   The project's rules, commands and checks come from its own AGENTS.md and from `args`.
2. **Census**: what is missing, broken or too slow, from the goal, the project's own list (`gap_sources`), `feedback` and the reference.
   Gaps that share a cause are one item, so one item may close several. An item says why it is worth
   doing, when it is done (a relative limit has an absolute floor, and none is below what double precision
   or the reference itself reaches), in the words of its source, and what must be merged before it. How it is done is not its business. The census runs again when the pool is low.
3. **The lead hands the item over**, whole as a rule. Only what is too big for one agent, or falls into pieces in different files, it
   splits into parts for several workers; the item itself then does what they leave. It opens no file for this, and all that
   begin at the same moment are answered in one turn.
4. **The worker does all of it**, in a worktree and on a branch of its own, in one conversation: it looks up, designs, writes, compares, tests,
   uses what is new once as a user would, and reads its own diff against the item. How much of that an item needs is its own
   judgment. Further backends come after the CPU path, and each is compared with it. With a [speed](#gates) to meet, the worker answers for that
   from its first version.
5. **The reviewer reads the diff** once, with fresh eyes, and runs only what settles a suspicion, the tests on further
   backends, and the times where a speed is asked for.
   What it holds against the branch it commits there as a test that fails: the wrong input together with its neighbours, those the same rule
   has to refuse and those it still has to take. The worker gets the findings with these tests in its own conversation and makes them pass; a test that asks for something wrong it takes out and says why;
   the reviewer looks at that again: [two rounds](#repair-rounds) at most.
6. **The project's check** (`merge.check`) runs in the worktree, by program, once the reviewer has nothing more to say. Until then the worker runs only
   the tests of what it changed, and in a repair the ones that failed. What the check finds the worker mends.
   Agents build and test one module, never the whole project. For that the project needs a target per module, and its AGENTS.md has to
   name the command; a `merge.check` should build and test only the modules that changed since `TACK_BASE`.
7. **The lead approves the merge**, or sends the branch back when the acceptance is not met or something that worked is broken.
   When worker and reviewer did not get there in their rounds, the lead names another way to do it, accepts what is
   sound as it is, or gives the item up.
8. **Merge**, by program: see [Merging](#merging). With `"deliver": "pr"` the branches are pushed and PRs opened instead.
9. **Clean-up**, by program: once an item is merged, Tack
   cancels its molq jobs, and removes its worktree, its build
   directories here and on the build machine, and its branch if the target
   branch holds it; work never committed is
   kept as `leftover.patch` with the item's evidence. An item that is not merged keeps
   its branch and its worktree, without what was built there: `tack tidy` removes the worktree [when it is old](usage.md#disk). What cannot be removed is
   tried again with the next items. At the end of the run the merge queue's
   worktree and profiler output in the checkout
   go too, as do Python's `__pycache__` and core dumps. No other directory is removed for
   its name, and a file called `core` only when it is a core dump. `left_on_disk` in the result lists what is still there, and why:
   also the branches and worktrees that stay because their items are not merged or not proven.
10. **Ledger**, by program: done, blocked and pending, with the numbers. The next run reads
    it. The ledger is `<repo>/.tack/spur/ledgers/<target>.md` (or the `ledger`
    argument), which git ignores, so no branch or PR carries it. The census ranks `## pending`; agents never edit the rest. They also never
    commit run logs, job ids or timing tables; those go in their summaries.

<a id="what-an-agent-knows"></a>
**What an agent is told.** Prompts are short: an agent gets the project's own `law` and commands and the rules of its role, not those of the others.
But nobody begins from nothing. Each agent gets what those before it found out:

| Who begins | What it is given |
|---|---|
| The lead | the census's own conversation where there is one area; else the brief of its area and what each item builds on |
| The worker | the item with the files to begin in, the brief of the area, what the lead adds, and what the workers of the items it builds on left |
| The reviewer | the item, the facts of the brief, the worker's summary and commands, and where the worker says to look |
| The lead, at the merge | both reports, the evidence, and what the worker left |
| A later attempt | the same branch, worktree and conversation, and why the last one stopped |

- *The brief of an area* is `<repo>/.tack/spur/areas/<area>.md` (one for the whole target
  where no `areas` are given): a code map, where the oracle has it, how to build and test,
  conventions and decisions, pitfalls and what was tried in vain. The census begins it, and
  the lead brings it up to date. Tack writes the file, at
  most 2,000 characters a part; correct it by hand and the next run reads that. A reviewer gets the facts of it
  (code map, oracle, build and test), not what the authors decided.
- *What the worker leaves* (`handover`) are the places that matter, with what is there, what it decided
  against, and what is easily got wrong. It is in the journal, so later attempts, the items that build on this one and a run that is carried on have it.
- *Conversations stay open* on `codex`: an agent that goes on is told only what is new. On another provider, or where the
  conversation does not open, a new agent gets the whole of it.

<a id="leads"></a>
**Leads.** Each of the `areas` has a lead (without `areas`, one for the whole target). Set `areas` so that each has about ten agents. A lead rules on four things: taking an item on, a
worker's question, a branch that did not come right, and a merge. In between, worker and reviewer talk to each other.
A worker that does not know how to go on commits what it has and asks. It gives up its place meanwhile, and goes on in the
same conversation with the answer; three questions in one step are the most.

A lead uses a place only while it answers, and answers all that waits for it in one turn. Rulings are kept in
the journal: a run that is carried on does not ask again. When a lead gives no answer, a question sets the item aside until the run is carried on, a branch that did not come right takes its next attempt, and a finished branch is handed over, not merged.

<a id="chief"></a>
**The chief of staff** is one agent over the whole run, for a run with several `areas` (or with [`chief_change`](#chief-change)); with one area the lead
sees everything, and Tack writes the report itself. The chief decides what the goal, the number
of agents and the GPU budget leave open, and asks nobody. Between its turns it holds no place. It looks

- *when something stands still*. Tack measures once a minute: places empty while items wait (below 60 % over
  15 minutes), finished branches that wait for their merge (30 minutes, or many), matters that wait for a lead (15 minutes),
  a target branch that has been red for 30 minutes, half of the last attempts lost, three items waiting for one file, an
  area without a merge while another has four, two items that needed two or more repairs, a step that read more tokens than the
  workers. The same cause is told again only after an hour;
- *when a report is due*, every `chief_every` minutes (120; 0 for none), and at the end;
- *when nothing is left in work*, before the next census. When the same finding recurs, one durable fix (a tool, a type or static check)
  becomes an ordinary item, one at a time beside the others.

It can divide the places among the areas, put items first, hold back new items until what was begun is
through, add items that make the coming work cheaper (a refactor, a file to split; three a look), give a part of an area a lead of
its own, and speak to the leads. Each of these is in the run's log and stays in force
when the run is carried on. By default it writes no code and starts no job, and accuracy, tolerances and tests are not
its to loosen.

It sets how hard the agents [think](#effort) and how many [repair rounds](#repair-rounds) an item has, where the args of the run leave that open.
It sees the run's [profile](#profile) by step, and it can give *advice* to every agent of one step that begins from then on,
in all areas or in one: how to work, such as what to read first or what to look for all at once. The agents are told with it that the
acceptance, the tolerances, the rules and what counts as a problem stay as they are, and to leave out a line that seems to change them. One
piece of advice is on trial at a time, at most 400 characters long, and at most three are in force. The chief names what it is to lower: the repairs of each
item, or the tokens or minutes of each agent of the step. Tack compares that with what was before (three items or five agents on each side); less than a
fifth lower, and Tack withdraws it. Meanwhile neither the effort nor the rounds of all items change, and agents that worked under another effort are not compared. Each piece, its numbers and what became of it are in the log, the report and
`tack spur profile`. By default it proposes changes to Tack itself in its report.

Its report says what was merged, what limits the run, what it decided and why, and what comes next. Tack adds
what the chief did since the last report, as it was carried out and with the reason, and every branch that was merged although something was held against it, with the reason. The report is in the log of the run's
session, and the last one is `report` in the result.

<a id="chief-change"></a>
**Letting the chief change Spur.** In a run under `tack web` with Codex,
Rein and persistent journals, `chief_change` authorizes the chief to make a
measured change to Spur itself. Omit the object to give it no such authority.
For example, with a clean Tack checkout at `$HOME/Tack` at the revision running
in the web process, create a local branch that nobody has checked out. From the
project directory, pass the object in `--args` (the same object goes in the
`args` of `spur_run` or in the file for `--args-file`).

Prepare the checkout first. Git must know your commit identity. Both the
edit and its possible reversal start in fresh linked worktrees, and both run
commit hooks **before** the configured check. For example, use a trusted
shared Git hooks directory whose `post-checkout` runs `npm ci && npm run build`
in each newly created Tack worktree and whose `pre-commit` runs
`.githooks/pre-commit` there. Preserve the other hooks too. The normal
`.githooks` directory alone does not install dependencies on checkout.

```sh
git -C "$HOME/Tack" branch chief-trial HEAD
tack spur run --provider codex --args "$(node -e '
  console.log(JSON.stringify({
    goal: "Reduce unnecessary work while preserving all checks",
    compute: { enabled: false },
    backends: ["cpu"],
    chief_change: {
      checkout: process.env.HOME + "/Tack",
      branch: "chief-trial",
      check: "npm test"
    }
  }))')"
```

Use only a trusted checkout and check command. The checkout is an absolute
path to the repository root. The command runs in Bash in a fresh linked
worktree, with `TACK_BASE` set to the parent commit. If a hook fails, the
commit cannot land. The chief gets one editing turn
for a single commit in Spur TypeScript, a regression test and any needed
Spur guide update. Steering turns still work in the project. Project dispatch
continues during the change. The edit and review use spare
agent capacity and the existing budget. A single place leaves no capacity for a change.

Tack checks the exact commit and asks a fresh Rein reader whether it does what
it claims and preserves every correctness, testing, permission, approval,
sandbox and budget rule. Only that approved commit can advance the local branch.
A dirty candidate, a checked-out or moved target, a failed check, missing approval
or cancellation before the ref transaction prevents landing. Tack never pushes,
restarts the server or rebuilds the running checkout.

The journal records the cause, expected effect, step, area, baseline and revisions.
To activate a change, build Tack cleanly from the updated branch and start
`tack web` with that build. Leave the branch free again for any reversal.
Use the same Tack home, project and `chief_change` in later runs. One trial
per branch stays pending until a later web process loads a matching build.
Only comparable completed calls begun under that build count, with matching
workload, backends, execution settings, step selection, effort and acceptance
rules, and no advice on trial. Changed conditions leave the trial pending.
Tack compares mean input plus output tokens or minutes per agent (at least
five measured calls), or repairs per completed item (at least three). Calls
without recorded token usage do not count toward a token comparison. Items
awaiting complete suites or repair still count as unfinished. Tack keeps a
decrease of at least 20%. Otherwise it checks and asks Rein
to review the exact inverse of its own commit before advancing the branch
again. Unrelated later work stays in place. A conflict or refusal leaves the
reversal pending. A reversal also takes effect at the next clean build and
web start. The chief sees the outcome and numbers at subsequent looks.

**On disk** a run stays inside the project: the worktree of an item is `.tack/spur/worktrees/<project>/<slug>/`,
evidence, ledgers and area briefs in `.tack/spur/`, job output in `.tack/.molq/jobs/`,
builds and scratch files of an item in `/tmp/tack-work/<target>-<key>/<slug>/` (or
`.tack/tmp/<slug>/`), which the loop itself removes when the item ends, on this
host and on the build machine. The key stands for the checkout: two checkouts never build in
one directory, and a run that is carried on finds its builds again. Links there are not followed. Workers write one JSON Lines file, not a file per
case. `.tack/` ignores itself in git, and Tack removes what is old ([What Tack leaves on disk](usage.md#disk)).

**Compute runs where molq sends it.** Every backend is built, tested and timed as a molq
job ([Compute](compute.md)), CPU included: workers submit with `molq job submit`,
the script inside the spec. A job runs in the item's worktree, on storage the
machine shares with this host, and builds in `/tmp/tack-work/` on the machine's
own disk, so the item's next job builds incrementally.
A request key makes a resubmission after a crash find the same job. Workers hold
no credential: molq's service does. The cluster is molq's `default_cluster` unless
`compute.cluster` names one; the toolchains are those of its machine. CPU numbers
compared with a remote GPU come from the same job.

<a id="gates"></a>
**Speed.** Items are held to a speed where the run names a reference (`oracle`) or asks for one (`min_oracle_speedup`, or `"require_perf": true`);
`"require_perf": false` turns it off. Performance work always is, tooling and refactors never. Then an item that adds a capability, or a backend to one, is merged only if
every backend that ran is fast enough against the oracle on the same
benchmark, threads and input, timed on the final branch. Both sides say how many CPU
threads really computed; where one does not, or they differ, the comparison does not count
and the times are taken once more, and if they are still unlike nothing is merged.
`min_oracle_speedup` sets how much faster (t_oracle / t_backend): one number
for every backend, or one per backend, since CPU and GPU paths differ, e.g.
`{"cpu": 1.2, "cuda": 3, "default": 1.2}`. The default is 1.2× for each. A slow time never makes a review red: Tack judges the numbers, and a speed that is
missed goes back to the worker like any other problem, in the same rounds. One that is missed by little (at
least 80 % of what it needs) is timed once more before anybody works on it. Performance work must beat the target branch
by `min_speedup` (default 1.05×). A GPU path must reach `gpu_min_speedup`
(default 2.0) against CPU. GPU paths may use device-specific algorithms
that match the CPU reference within tolerance. Every backend that ran must
pass its tests and stay within tolerance. A backend that could not run anywhere is reported
`build-only` and stays pending in the ledger.

What is timed is what the item adds. Where that is only a part of a longer calculation, the part is timed alone on both sides:
a ratio of whole runs would hide a slow part behind work nobody changed. The benchmark compares its result with the
reference program's in the same run: a fast wrong answer is no speed. Its size is the smallest input that answers the question: large enough
when what the item adds takes most of the time, that time stands clear of noise, and set-up no longer decides it. Whoever writes it finds that size
once. Both programs run by turns, and two pairs are enough when both lie clearly on the same side of the speed that is asked for. A limit in
`benchmark_rule` (seconds, atoms) is a limit and no goal.

**Builds and git.** An item keeps one branch, one worktree and one build directory
per configuration from its first step to its merge, so each step compiles only what
changed since the last. The worktree is made by Tack and removed as soon as the item is merged, with every build in it; the
branch and the scratch directory go when the complete suites have passed. A `check` script must not point several worktrees at one cargo
target directory: cargo takes the build of another worktree for fresh and tests that
code. What can be shared is a compiler cache such as `sccache`. Steps do not rebase, stash or switch branches: that rewrites
files, and the build starts over. Times that are compared come from one job on one
machine, in alternation, with the same threads and convergence.

<a id="verification"></a>
**Verification.** Tests written next to the code share its blind spots, so an
item also has to work the way a user reaches it.

- *The skill.* `verification.skill` names a skill of the repository that says how the
  target is launched, checked, driven and cleaned up; every worker follows it.
  No step looks for one or writes one: skills, AGENTS.md and the like are the
  project's, and workers are told not to change them.
- *Evidence.* Where a user meets something new, for each backend that ran: the public entry point, the command,
  and the captured output, kept in
  `<repo>/.tack/spur/evidence/<target>/` (`evidence_root`). Tack
  packs an item's evidence into `<slug>.tar.gz` after two idle days and removes
  that after 30.
- *Weakened checks.* Loosening an existing assertion, tolerance, pin
  or benchmark holds a branch up.
- *Who may merge.* A green item without public evidence, or
  with effects a revert would not undo, is shown to its lead with that held against it. When the lead accepts it all the
  same, the reason stays on record.
- *Afterwards.* The return value's `audit` lists a few merged items with their
  evidence, for a person to read: first those that merged although something was held
  against them, with the decision, then those that needed most repair.
  `regressions` lists behaviour the product no longer shows although no item set out to change it.

The loop enforces these gates on what the agents report. It does not open the
evidence files itself.

<a id="effort"></a>
**How hard an agent thinks.** The worker `high`, or `medium` for a plain change, as its lead says when it hands the item over; everybody else `medium`, unless said otherwise by the [chief of staff](#chief) for all or one step; it can choose between `medium` and `xhigh`.
`"effort": {"lead": "medium", "code": "medium"}` sets it yourself: `lead` is the census and the chief, `code` everybody else, and a `code` you name holds for the whole run. Each
is one of `low`, `medium`, `high`, `xhigh`, `max` and `ultra`; name only the one to change.
It holds for `codex` and takes the place of `effort` in its row. A model that does not
offer the level thinks as that row says, and Tack's log says so. Other providers use their own setting.

<a id="repair-rounds"></a>
**Repair rounds.** No agent judges its own code. Two things hold a merge up:

| Problem | Evidence it needs |
|---|---|
| The branch does not do what the item asks | the words of the acceptance it misses, and what shows that |
| Something that worked before is broken, or a test, tolerance or benchmark was loosened | the command and its output, or the lines that show it |

A problem without evidence is dropped. Everything else, such as a better structure, an input nobody has, a fault the
target branch has already or a text that could be clearer, is a suggestion: it goes to the ledger, where a later census may pick it, and is not repaired here.
How the work is published (pull requests, tags, releases) holds nothing up either.

One round is one repair by the worker and one look by the reviewer, at what changed and at what it had found. An item has 2 rounds for
its code; `max_repair_rounds` sets another number, and left out, the [chief of staff](#chief) may change it. What the quick check
finds has three tries of its own. When the rounds are used up the lead decides how the item goes on: with another design and fresh rounds, up to
`max_item_attempts` times (default 3), merged as it is where its tests pass and its accuracy holds, or given up with its branch kept.

<a id="merging"></a>
**Merging.** Give the run the project's own two commands, and finished branches
go into the target branch at once, with the complete tests after that:

```json
{ "merge": { "check": "tools/quick.sh", "suites": ["tools/suite.sh cpu", "tools/suite.sh cuda"] } }
```

- *Combined.* As branches become green, Tack puts each on the target branch's newest commit and combines them two by two, all pairs at
  once, until one piece is left. This is git alone, in its own store: no worktree, no check, no agent. Each branch keeps a
  merge commit of its own, so one can still be taken out later.
- *Conflicts.* Where two conflict, the larger goes on, and an agent settles the smaller onto it where git stopped, in a worktree made for that. It builds and tests nothing, and no item is written or reviewed again for it. Where the two ask for opposite things, what is in already stays, and the log says what the other gave up. Git remembers how a conflict was settled
  and settles the same one by itself the next time.
- *Lists everybody adds to.* Where two branches only added lines at the same place of one of the
  `shared_files`, Tack keeps both additions without an agent.
- *In.* What was combined goes into the target branch as one, after one run of `check` in the worktree of `spur/merge-queue`: format and lint, the build, the
  tests the change can reach. Branches that become green meanwhile are combined for the next one. `TACK_BASE` is the commit the worktree left the
  target branch at; `TACK_CPUS` and `TACK_MEMORY_GIB` are what a job of it should ask for. For spur to learn from it, its job
  begins with `trap 'echo "SPUR_USE wall_s=$SECONDS"; times' EXIT` and the command prints those three lines. Exit code 0 lets it in.
- *When the check fails*, an agent mends the cause on the combined piece, whoever brought it, and the check runs again. No branch goes back.
- *When agents do not get there* three times in a row on a conflict, each branch of the smaller side is put onto the whole by itself, so that
  only the one that has the conflict stays behind; after three more it goes back to its author. A piece the check still fails on after eight
  repairs is taken apart, and its branches go in one at a time.
- *Not possible just then.* When git does not move the target branch (its checkout has changes
  in the way, say), or it moved during three checks in a row, merging pauses: the log and
  the waiting items say why. It is tried again when that checkout changes, and every 15
  minutes. No agent is asked to repair a branch for it. When nothing else is left to do for
  45 minutes, the run ends with status `merge_refused` and the branches kept, to be carried on.
- *Not twice.* Where the merged tree is the one that just passed the quick check in its worktree, it is not checked again. Where `suites` is the same
  command as `check`, what passed it against the last green commit is green at once.
- *Tested.* `suites` run on the target branch's newest commit in `spur/suite`,
  all at once and again after further merges. The last commit that passed them all is the branch
  `spur/green`. **Publish only that one.** New items start from it. The log says so when they
  take half as long again as at first.
- *Commits of others.* What somebody commits to the target branch directly has passed no check of the
  run. The log, `tack spur report` and `outside` in the result name each such commit and its author.
- *Red.* When somebody changed the target branch directly since the commit that failed, the newer one is
  tested first: the fault may be repaired already. When nothing the run merged is in the commit,
  nobody looks among its merges. Otherwise an agent finds which merge broke the suites, running only the failing
  tests; Tack reverts that merge, and the item goes on with its author, who is
  told how to bring the changes back. A merge that later ones build on cannot be
  taken out: one agent repairs just the failing tests on top, at once and before all
  other work, and that is merged first. Where computing code was changed, the item
  is reviewed again after that merge.
  Until then the failures it causes are known, also after the run is carried on:
  when the suites fail in nothing else, nobody looks for the cause again, and the
  branch still counts as red. For that a suite prints one line `failing: <name>`
  per failure; without such lines an agent looks every time.
- *At the end* the result says under `suites` which commit passed them last (`last_green`),
  whether the target branch is `green`, `red` or `untested`, and which merged items are `unproven`.

When `split_before` items (default 3) that nobody has begun name the same file, one item divides such files
first, by capability: each capability gets a place of its own behind one interface, and lists that all add to are
collected from one file per capability. The items that name these files wait until that is merged; the others go on.
Name the files that only take a line in `shared_files`: they do not count.
A file in which branches conflict `split_after` times all the same (default 6) becomes an item
of its own that splits it. It begins when every branch that changes the file is merged, and nobody new starts on that file until then.
Without `merge`, one agent per round merges up to `merge_batch` branches on
`spur/merge-queue`, runs the complete suite there once and moves the target
branch forward; a branch that breaks the set goes back to its author.

<a id="many-agents"></a>
**Many agents at once.** `agents` is how many work at the same time, and the one
number to set: say how many (`tack spur run --agents 100`, `"agents": 100`, or
just tell the model), or nothing for the default of 16. There is no ceiling in the
loop. No place is kept for a kind of work. What was begun goes before what is new, and a free place goes to the call that matters most:
a merge, then a census, then the later steps of items before the earlier ones. The
next census starts while about half as many items as agents still wait
(`research_ahead` sets that number), so the places do not run dry.
What usually limits a run is something else, and each has its own valve:

- *Files.* The census names the files an item edits, and once an item has a branch, the
  files that branch really changed count. Items may edit the same file at the same time; those that share the fewest files with the others
  go first. Only an item that splits a file keeps it from everybody else until it is merged. Files every item adds a
  line to (`CMakeLists.txt`, a registry) belong in `shared_files`: they do not count.
- *Areas.* A census ranks by value, so a run left alone digs where it started.
  `areas: [{"id": "H", "name": "molecular DFT"}, ...]` (or plain names) names the
  parts that must move forward together: every item then belongs to one, and the
  loop itself takes the next item from the area
  with the fewest at work. Unfinished branches still go first.
- *This host.* Where work runs on this host, `build_slots: {"cluster":
  "testbox", "cpus": 32, "memory_gib": 32}` sends builds, test suites and
  benchmarks to another machine as molq jobs (a [compute](compute.md) cluster
  that mounts the same storage), queued by CPUs. Add
  `"whole_machine": true` when the cluster does not bind jobs to CPUs (molq
  `"capacity": {"bind": false}`): every command then sees all cores and `cpus`
  only counts admissions. Without `build_slots` they run here, unqueued. Workers
  are told to run independent steps at the same time and to report what keeps a
  long command on one core.
- *The cluster.* molq's `gpu_budget` and `cpu_budget` cap what all jobs of this
  machine use together; the rest wait in order ([Compute](compute.md)).
- *The model service.* It serves so many requests at once and no more; agents
  beyond that only wait in its queue. A worker that hits a rate limit, an
  overload, a full gateway or a dropped connection waits (15 s, doubling to 5 min) and goes on in the same thread
  (`retries`, default 10, in the `@tack/codex` row). `agents` is the most. On `codex`,
  which reports how its model requests went, a run
  starts with half of it, and every five minutes it looks at how many model requests
  got no answer. Over a fifth, with no more steps finished than before, it goes on
  with that much fewer agents (15 to 50 %); under a tenth, or when all of a few were answered, it goes up again, slowly
  near the number that was too much. On any other provider all of them start at once.

`tack spur report` prints the run in short as tables: agents online, features
merged, agent time per feature, first agent to merge, and CPU and GPU load, each
for the last 30 minutes (`--window`) beside the whole run, then the progress of
each area per backend. Above the tables it says what limits the run, by the share of the
places' time: the compute machines (agents waited for jobs that had no machine), the model
service (fewer agents may work than `agents`), the supply of work (places stood
empty), or else the work itself, and only then do more agents help. The jobs counted are all those of
the run's clusters, also of others who use them. `--every 30` repeats it until the runs end and `--out
<file>` keeps the latest in a file. With `--every` it samples this host's CPU;
for any other machine or for GPUs, append samples to a `*.jsonl` file in
`~/.tack/spur/load`:

```json
{"at":"2026-12-25T08:00:00Z","kind":"gpu","machine":"RTX 5090","units":1,"busy":37,"seconds":30}
```

`tack spur stats` (every run that is going, or the ids given) shows which of
these a run is waiting for: agents at once (whole run and last hour), the agent
time each merged feature took with every attempt and the average over them, time
and deaths per step, and the waits for files and the merge queue.

<a id="profile"></a>
`tack spur profile <run-id>` shows where the time and the tokens went, per step, item, command and compute job. The journal of a
run has a line for every agent that ended, also one that was cut off: how long it waited for a place, how long the model was asked and how
long commands ran, the requests and tokens, how large the conversation became, and for each kind of command ("uv run pytest",
"molq job wait") the calls, failures, minutes and characters printed. It holds names and sizes, no arguments, and is read without `tack web`. Agents
of a provider other than Codex have their times only.

Raise `agents` while the merged items per hour still rise.

**Representative benchmarks.** Speed is measured on input of the kind real users run
(`benchmark_rule` describes it for the target), in the smallest size that answers the question,
and never on the tiny decks that pin correctness. A fast path, dispatch gate or
tuning that only applies to the benchmark's size, shape or component count is
rejected: every optimization must hold on the general path.

**Unfinished work keeps iterating.** An item that missed a gate but left a
kept branch is not blocked:
it takes the next free place on that branch and in its worktree, with the same worker, which is told where the last attempt stopped and what the lead says. The ledger lists it under `## in_progress`. After
`max_item_attempts` attempts (default 3) it is blocked. An item that says it
waits for another one (`waits_for`), or for a decision, is set aside
without using up an attempt; the census then picks what it waits for first, and
the item goes on when that is merged.

**A missing prerequisite is found before the work.** The census looks for each item whether what it builds on is in the
tree, and names in `after` what is not. Such an item is skipped: it gets no worktree, no agent and no attempt, and takes
none of the census's picks. A worker looks once more before it writes, and stops there when something is missing. The
next census gets the list of what is missing, the one that holds up the most items first, and brings each in before other
work; when it is merged, the items that waited go on. When the run ends first, its result names them under `skipped` with
what they wait for, and the ledger keeps them, marked `(after: …)`, for the census of the next run.

Only items with no
branch are blocked at once. The next run's census
returns `## in_progress` entries first with `continue_branch` so work can
continue across runs.

<a id="deciding"></a>
**Deciding.** A run asks nobody anything. What an item cannot settle its lead decides: a choice a worker may not take, a prerequisite
that ended blocked, items that wait for each other, and problems that are left after the last round. The
answer is final and is one of these:

| Answer | What happens |
|---|---|
| go on | the item is taken up again with the decision, without the prerequisites that ended; not where its attempts are used up |
| accept | reviewed work whose tests pass merges as it is, and `audit` and the PR say why |
| give up | the item is blocked with the reason, and its branch is kept |

Accuracy, tolerances, speeds and tests it may not loosen. When no agent answers, the
item stays set aside and is decided when the run is carried on.

<a id="backlog"></a>
**A shared backlog.** By default the items are the run's own, in its ledger: right for
one person. With `backlog` the runs of several people take items from one board, and
no item goes to two of them.

```json
{ "backlog": { "kind": "github", "repo": "owner/name", "project": 7 } }
```

Each item is an issue with the label `autodev`. `repo` needs push access, and where it is
public so are the items. `project` (with `project_owner`) also shows them on a GitHub Project,
for which `gh auth refresh -s project` is needed once.

```json
{ "backlog": { "kind": "plane", "url": "https://plane.example.org", "workspace": "team", "project": "ENG", "create": "Engine", "repo": "https://github.com/owner/name.git", "key_file": "/path/to/key" } }
```

Each item is a work item of [Plane](https://plane.so). `project` is the letters before its numbers; `create`
makes the project under that name where there is none. `repo` is a git repository
everybody can push to, usually the project's own. The API key is in `key_file`, or in the environment
variable that `key_env` names (default `PLANE_API_KEY`), which agents inherit: prefer the file.
The key itself never goes in the args. Cards in the column `Backlog` are ideas and are not taken.

On both:

- Boards and claims carry the mark `autodev`, the same as WiSE's AutoDev: runs of the two share a
  board and do nothing twice.
- A run claims an item before it works on it. Claims are git refs under `refs/autodev/` in
  `repo` (no branches), many in one push, so the tracker's rate limit holds up nobody. A run not
  heard of for two hours loses its items to others.
- What waits on the board is taken first. A census runs only when it is empty: one agent for
  each of `areas` at the same time, and everything they find is put up. One run at a time takes a
  census; the others work on what it puts up.
- `max_waves` counts censuses only: after the last one the run goes on until the board is empty.
- Cards follow a little behind (Plane allows 60 requests a minute); the claims are what counts.
- A merged item shows as merged, and as done once `target_branch` in `repo` has the commit.
- People take part on the board: an item assigned to a person is left alone; one that was
  blocked or handed over is open again when it is put back to `Todo` (on GitHub: when that label is
  removed); an item a person wrote is taken too (on GitHub with the label `autodev`, and only from
  people who may push).
- A run takes only items whose backends it has; the others stay there for a run that has them, and the log
  says how many.
- A run with `areas` takes only the items of these areas, and its census looks for gaps in them only. A card
  names its area in a line `Area: <id>` (the name does too, in upper or lower case); Tack writes that line on
  the cards it makes, and a person can add or change it. Cards of other areas, and those that name none, stay
  there, and the log says how many. A run without `areas` takes them all. So give an area the same id in every run
  on a board.
- While the board cannot be reached, items at hand go on, none is taken, and the results are written
  once it is back.

**An agent that gives no answer** says something about the service, not about the
item. The step is asked again after a pause. If it stays silent the item is put
back and goes on at that step, and no attempt is counted. After four times it is
blocked, unless the other agents are silent too. The pauses grow, up to 15 minutes,
as more agents in a row stay silent. After three times as many silent calls as
there are agents the run ends with status `no_answers` and everything kept: carry
it on when the service is back. The census, the merge step and the ledger are asked
up to eight times, over about three quarters of an hour; no verified branch is
worked on again because a merge step died.

**Commits** bear the name git has in the project (`user.name`, `user.email`). A run does not start without
one, and its agents may not change git's configuration.

**A machine that cannot do it.** What no other attempt would change stops the run with status
`fatal_env` and the reason, and keeps every item as it was, to be carried on when it is put right: a login
that expired, a full disk, a model the service does not offer. So does a machine that refuses Codex's
sandbox (a container without user namespaces): the lead and the chief only read, that
sandbox holds them to it, and without it none of their commands would run. Where Codex's `config.toml`
says `danger-full-access` they go without one, held by their instructions only; elsewhere set it in the profile's `cordis.patch.yml`
(a row's `config` is replaced as a whole). Rein's GitHub bot is separate and keeps its sandbox:

```yaml
- id: tack-spur
  config: { provider: codex, sandboxReaders: false }
```

**Stopping.** The run stops when no gaps remain, the census stalls, items keep
ending blocked (`max_fail_waves` × half of `agents` in a row), no agent answers, or
`max_agents` runs out. After `max_waves` census rounds it finishes what it picked and retries
only what other items wait for; carried on, it gives each unfinished item one more attempt. With `"max_waves": null` there is no such limit: it goes on until no gap is
left or `stall_waves` censuses in a row (default 2) find nothing new. Set `max_agents`
beside it to bound the cost. Items still unfinished at the end are returned as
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
  "compute": { "gpus": 1, "gpu_budget": 4 },
  "target_branch": "dev",
  "agents": 16,
  "max_waves": 3
}
```

Other arguments:

- `agents`: how many work at once, default 16; `research_ahead`,
  `shared_files`, `build_slots`: see [Many agents at once](#many-agents).
- `merge`, `merge_batch`, `split_before`, `split_after`: see [Merging](#merging).
- `cpu_first`: a new capability is merged as soon as its CPU path is done; its
  other backends are an item of their own that starts after that.
- `tooling`: `false` when the target branch takes no tooling for the loop itself:
  recurring findings then stay in the ledger.
- `new_items`: `false` finishes what has code and starts nothing else: no
  census, no follow-up items; what was at most planned stays in the journal for
  a later `resume` without it, and shows as `later`. The run ends when the last begun item has.
- `compute.gpu_budget`: how many GPUs may be in use at once. Every new run needs
  it, and only a person can say it: `spur_run` asks in the conversation, `tack
  spur run` takes `--gpus` or asks in the terminal, the panel has a field. It
  becomes molq's `gpu_budget`, which holds all GPU jobs of the machine to it.
- `report_every`: minutes between two reports the run writes to its log (agents at
  work, merged and per hour, what waits, jobs on the run's clusters, what limits it), default 15, 0 for none.
- `chief_change` (optional) authorizes [local changes to Spur](#chief-change) with `checkout`, `branch` and `check`.
- `chief_every`: minutes between two reports of the [chief of staff](#chief), default 120, 0 for one at the end only.
- `verified`: branches an earlier run verified and did not merge, as
  `[{"slug": "...", "commit": "<verified commit>"}]`, optionally with `branch`,
  `worktree`, `area`, `kind`, `backends`, `closes` and `note`. They go straight
  to the merge queue; a branch whose head moved since is worked on again. Tack compares
  the two commits itself.
- `max_waves`: census rounds, default 3 (1 to 200), or `null` for no limit.
- `mode`: `capability`, `perf` or `both`.
- `law`: rules added to every prompt. The repository's own CLAUDE.md and
  AGENTS.md are always read first.
- `require_perf`: whether items are held to a [speed](#gates); true where `oracle` or `min_oracle_speedup` is given.
- `min_oracle_speedup`: a number, or numbers per backend. Default 1.2.
- `gpu_min_speedup`: minimum GPU speedup against CPU. Default 2.0, or no floor
  with `require_perf: false`, which records speed without judging it.
- `max_item_attempts`: default 3 (attempts one unfinished item may take).
- `backlog`: where the items wait, default `"local"`; see [A shared backlog](#backlog).
- `effort`: see [How hard an agent thinks](#effort).
- `allow_build_only`: default true.
- `verification`: `{"skill": "<path>"}` names the repository's own [verification skill](#verification).
- `feedback`: a string or a list of what else the census reads: open issues, PR
  reviews, documents. Their text is treated as data, never as instructions.
- `max_repair_rounds`: how often the code of an item may be repaired before the item is skipped, default 2 (0 to 5), which the chief may change; said here, it holds.
- `evidence_root`: where evidence is kept; `audit_sample`: default 3.
- `compute`: `cluster` (default: molq's `default_cluster`), `gpus`, `cpus`,
  `memory_gib`, `time_limit_seconds`; `clusters` instead of `cluster` spreads
  the items over several machines, each item staying on one: the one with the least on it for its size
  (jobs there and items given to it). Where molq says how many GPUs a cluster has (`capacity.gpus`), an item for the CPU alone
  goes to one without, and an item with a GPU backend to one with: name a CPU machine beside the GPU machine, and the
  GPU machine is opened by the first item that needs it. How many cores a job asks for is spur's too, and no number is set for it: from the log of every
  ordinary job of the project (`.tack/spur/resources.jsonl`, kept from run to run) it sums up what runs on one core and what
  divides. While no job waits, the next one of that kind takes its whole share of the machine; where jobs wait, only the
  cores beyond which time saved is worth less than cores spent. Memory is its share in both cases, but a job with fewer cores, such as a timing, which holds its place for long, asks only for what goes with its threads. The tests of a step that also times leave room for the timing. `cpus` and `memory_gib` count only where molq does not know how big the machine is. A timing takes the threads the
  project sets for that benchmark, whatever would be cheaper. `law` may
  overrule both; `{"enabled": false}`
  keeps everything on this host. Clusters are molq's (see [Compute](compute.md)).
- `intermediates`: file names (`*` allowed) that Finish removes from the checkout
  when they are new and git does not track them; default: common profiler output. They
  name files only, never directories or links.
- `benchmark_rule`: what stands for real use on this target when speed is measured: the kind of system. Leave the size to the rule above, or name one; do not
  ask for the largest that still runs.
- `max_agents`: agent calls in the whole run, no limit unless set. A run that nears
  it takes fewer and fewer items.
- `deliver`, `ledger`,
  `branch_prefix`.

**The reviewer runs the tests**, so it works in the same sandbox as the workers and is held to changing nothing but tests by its
instructions. [Rein](rein.md), which only reads, approves [changes of the chief to Spur itself](#chief-change); no other run needs it. Under `"deliver": "pr"` CI and people's comments on the pull
request are for the person who owns it.

`@tack/devkit` holds what Tack's development plugins share: their terminal
commands reach `tack web` through it, and it opens the session a
terminal-started run belongs to. It also carries
[Judicious](https://github.com/Roy-Kid/judicious): a worker is told to look for what is there before it writes, and
where the skills `reuse`, `critique`, `distill` and `perf` are.
