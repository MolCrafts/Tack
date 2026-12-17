# Superagent (GitHub)

For AutoDev pipeline reviews, see the [review-only service](#review-only-service-for-autodev).

`@tack/superagent` turns `tack web` into a long-running coding agent for
GitHub repositories, after OpenAI Symphony and DeepSeek's superagent
prototype. A person with write access comments `@tack <request>` on an issue
or pull request, or labels an issue `tack`. Tack then:

1. reacts 👀 and keeps a durable task;
2. runs Codex (`codex app-server`) or Claude Code (`claude -p`) in the task's
   own checkout;
3. pushes the work branch (`tack/<n>-<slug>`), opens the pull request
   (`Closes #n`), and replies with the worker's summary.

A failed CI run on that push, or review feedback, starts the next attempt on
the same worker session. A merge or close ends the task and removes the
checkout. Tack merges only its own fix pull requests, after an independent
review found nothing to change (see below); everyone else's are merged by a
person.

**Engineering discipline.** Every fix and every review follows
[Judicious](https://github.com/Roy-Kid/judicious), built into
`@tack/devkit`: the worker's prompt, the repository's own `WORKFLOW.md`
template included, ends with its rules and the path of each of its skills. A
fix uses `reuse` before adding code and `polish` before it reports ready; a
review reads the change through `critique` and `polish`, so duplicated or
misplaced code, a needless wrapper or a swallowed error is a finding like a
bug. Replies write no code and go without it.

**What a repository asks it to watch.** Tack is told nothing per repository:
with an App it serves every repository the App is installed on (`repos: []`).
Each repository's `WORKFLOW.md`, on its default branch, decides what Tack does
there unasked:

```yaml
watch:
  issues: true            # answer each new issue once, in a comment (read-only)
  pull_requests: true     # review each open pull request's head once (read-only)
  ci: [master, dev]       # CI red on these: an issue, then a fix in a pull request
```

- Reviews and replies run read-only. A review is posted as a comment; Tack
  never approves or requests changes.
- Tack's own fix pull requests are reviewed too, each head in a fresh session
  that never saw the fix. When that review lists any finding (`"changes": true`
  in its result), the review goes back to the fix as a request; the fix pushes
  again and the new head is reviewed again. After three such rounds the pull
  request waits for a person.
- When the review finds nothing (`"changes": false`), Tack squash-merges the
  pull request at that head once its CI passed, or at once where the
  repository runs no CI. A red CI goes back to the fix as usual; a head
  pushed after the review is reviewed again before anything merges.
- On someone else's pull request the review is only posted.

**Switching it on.** The row is in the `web` profile and off until a
deployment patch switches it on. Everything is configured in that patch, and
secrets live in their own files, which the patch names. See
`packages/superagent/examples/enable.patch.yml`.

```yaml
- id: tack-superagent
  disabled: false
  config:
    repos: [your-org/your-repo]
    auth: token                      # or app: github.appId + github.privateKeyFile
    github:
      tokenFile: ~/.config/tack/superagent/github-token
    webhookPath: ""                  # poll only
```

```sh
tack web --patch enable.patch.yml
```

Secret files are read on every use, so you can rotate them in place. A secret
the patch does not name comes from Tack's credential store
(`tack auth set SUPERAGENT_GITHUB_TOKEN`, `…_APP_ID`, `…_PRIVATE_KEY`,
`…_WEBHOOK_SECRET`).

**Where to run it.** Run one `tack web` per set of repositories, and give
each repository to exactly one instance: two instances polling the same
repository both act on the same mention. Run it on an always-on machine that
can build the projects, with its DSH workspaces on local disk. Give it its own
user or container with no personal logins, because a worker without a
sandbox can read the whole machine.

**Where the work goes.** Each repository's mirror, task checkouts and records
go to the DSH workspace cloned from that repository (its git remote names
it), else to DSH's first workspace; nothing is configured for it. They are
written in molab's workspace format, so `molab serve` on that directory shows
every task in molab's workbench:

```
projects/superagent/
  work/<owner>__<name>/{mirror.git, <number>/}   mirror and checkouts
  experiments/<owner>-<name>/runs/number=<n>/     one run per issue or PR
    executions/eNN/                                 one attempt: status, journal, run.log
    knowledges/summary.md                           the latest summary
```

When the workspace is itself a checkout, `/index.md` and `/projects/` go into
its local `.git/info/exclude`. `stateDir` is used only when DSH has no
workspace.

- **Intake.** Polling (`pollIntervalMs`) needs no public URL. A GitHub
  webhook at `webhookPath` (HMAC with `github.webhookSecretFile`) gives lower
  latency. Both produce the same trigger ids, so they dedupe each other.
- **Credentials stay with the orchestrator.** Workers get no GitHub
  credentials: they are removed from the worker's environment, and the
  checkout's `origin` is a local mirror. Every comment Tack writes carries a
  hidden marker, so it never triggers itself, even when it posts with a
  person's token.
- **Repository policy.** A repository's `WORKFLOW.md` sets the worker, model,
  turn limit, hooks (`after_create`, `before_run`, `after_run`,
  `before_remove`), Codex sandbox and the Liquid prompt. See
  `packages/superagent/WORKFLOW.example.md`.
- **CI logs.** The worker cannot read GitHub, so before an attempt the
  orchestrator fetches the failing checks of the last push. An excerpt goes
  into the prompt, and the full Actions job logs go under the checkout's
  `.git/superagent-ci/`, so they are never committed. Slow CI is watched for
  up to 6 hours after a push.
- **Failures and recovery.** A failed attempt backs off (`10 s · 2^(n-1)`,
  capped) and is blocked after `maxAttempts`, with a comment saying why.
  GitHub outages and network errors are retried without counting against
  `maxAttempts`. A silent worker is interrupted after `stallTimeoutMs`.
  With `resumeOnStart: true`, a restart carries on with the tasks that were
  running or queued: an interrupted attempt is re-queued with a note, on the
  same worker session. Without it (the default), those tasks are left blocked
  until someone runs them again. Issues, pull requests and comments that
  arrived meanwhile are handled either way.
- **Panel.** When the row is on, open **Superagent** from the pane’s
  **New tab** menu. The watch counts follow the repository picker. Each repository
  groups its active tasks and the last seven days of activity. Expand the
  dashed row to see the rest of today's completed tasks.
  For each task it shows the pull request, branch, last push, the worker's
  live activity, the requests it received and every attempt. From the panel
  you can pause or resume the whole agent, run a task again, cancel it, or
  queue a new one, which is the same as commenting `@tack` on the issue.
- **Steering from a conversation or a script.** The agent tools
  `superagent_status`, `superagent_control` (pause, resume, retry, cancel) and
  `superagent_enqueue`. The owner-only `GET/POST /api/superagent`, and from a
  terminal `tack superagent status [owner/repo#n]`, `enqueue owner/repo#n
  <instruction>`, `pause`, `resume`, `retry`, `cancel` (through
  `@tack/devkit`, like `tack autodev`).
  `paused: true` in the patch starts the agent paused on every start;
  otherwise a pause set from the panel survives restarts.
- **Sandbox.** Where Codex's own sandbox cannot start (bubblewrap refused
  inside a container), set `codexSandbox: danger-full-access`; the container
  is then the only boundary.

## Review-only service for AutoDev

For [AutoDev pipelines](autodev-pipelines.md) a deployment can enable a
dedicated service without starting the issue scheduler. Example patch for
`tack web --patch review.patch.yml` with a GitHub token file readable only
by the service account and Codex configured on the worker.

```yaml
- id: tack-superagent
  disabled: false
  config:
    reviewOnly: true
    repos: ["MolCrafts/Atomiverse"]
    auth: token
    botLogin: your-github-login
    github:
      tokenFile: /run/secrets/tack-review-token
```

The service only accepts a repository on its allowlist, a PR number, the
full head SHA and an evidence SHA-256. It reads the PR and changed sources
from GitHub, checks that the head and evidence still match, and starts a
fresh, read-only Codex session in an empty directory. The model sees the
published evidence and source. It cannot approve, push or merge through
this service. The host posts a commit-pinned GitHub `COMMENT` review and
returns its ID, URL, verdict and findings to AutoDev. The verdict is an
application-level assessment. It does not set GitHub's approval state.
The on-disk receipt and review marker prevent duplicate submissions.
A changed PR head or evidence requires reconciliation.

AutoDev owns any edits, validation and updates to the original PR.
The normal label-based handoff described above stays available to the
classic workflow in a deployment running the scheduler.
