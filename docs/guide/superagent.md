# Superagent (GitHub)

For AutoDev pipeline reviews, see the [review-only service](#review-only-service-for-autodev).

`@tack/superagent` turns `tack web` into a long-running coding agent for
GitHub repositories, after OpenAI Symphony and DeepSeek's superagent
prototype. A person with write access comments `@tack-bot <request>` on an issue
or pull request, or labels an issue `tack` (taking the label off and putting it
on again asks again). Tack then:

1. reacts 👀 and keeps a durable task;
2. runs Codex (`codex app-server`) or Claude Code (`claude -p`) in the task's
   own checkout;
3. pushes the work branch (`tack/<n>-<slug>`), opens the pull request
   (`Closes #n`), and replies with the worker's summary.

A failed CI run on that push, or review feedback from a person with write
access, starts the next attempt on the same worker session. A merge or close ends the task and removes the
checkout; a review's or an answer's goes as soon as it is posted. A blocked
task keeps its checkout for the next request, until its issue or pull request
is closed. Tack merges only its own fix pull requests, after an independent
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
  repository runs no CI. "Passed" is GitHub's answer for the whole commit,
  asked again right before the merge: one green check suite does not count
  while another runs or has failed. A red CI goes back to the fix as usual; a
  head pushed after the review is reviewed again before anything merges.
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
    auth: app
    trigger: "@tack-bot"
    botLogin: "tack-bot[bot]"
    github:
      appId: 6200989
      privateKeyFile: ~/.config/tack/superagent/tack-bot.pem
    webhookPath: ""                  # poll only
```

```sh
tack web --patch enable.patch.yml
```

**App identity.** Install the GitHub App on the target repositories. For
MolCrafts, open the organization's **Settings → Developer settings → GitHub
Apps → tack-bot → Install App** and select the repositories it should serve.
The examples use MolCrafts' App ID and login. For another App, set its
`github.appId`, `botLogin` (`<slug>[bot]`) and `trigger` together. Existing
repositories can keep a custom trigger such as `@tack`.

Store the App's PEM file outside the checkout, readable only by the service
account (mode 600). Tack reads it when refreshing the installation token.
For settings omitted from the patch, Tack can resolve
`SUPERAGENT_GITHUB_APP_ID`, `SUPERAGENT_GITHUB_PRIVATE_KEY` and
`SUPERAGENT_GITHUB_WEBHOOK_SECRET` from its credential store.

Superagent checks the installation's App slug before requesting a token.
Replies, reactions and reviews require that token. On success it verifies
GitHub's returned bot login and, for pinned reviews, the commit ID.
If a receipt fails verification, check GitHub before retrying.
The development setting `auth: token` requires explicit `repos` and only
applies to REST reads and Git operations. API writes still require the App.

**Where to run it.** Run one `tack web` per set of repositories, and give
each repository to exactly one instance: two instances polling the same
repository both act on the same mention. Run it on an always-on machine that
can build the projects, with its DSH workspaces on local disk. Give it its own
user or container with no personal logins: Codex's `workspace-write` sandbox
can read the whole machine, and a worker without a sandbox can change it too.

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
  latency. Both produce the same trigger ids, so they dedupe each other. With
  `pollIntervalMs: 0` only the webhook reports: mentions, labels on issues,
  review feedback, finished checks and closing. Everything under `watch:` is
  found by polling alone, so such a repository gets a warning in the log and in
  the panel. The App's repositories are still discovered.
- **Who may direct it.** Mentions, labels and review feedback count only from
  people with write access; everyone else's are ignored, a review bot's too.
  `/codex` or `/claude` in such a request picks the worker for that task, ahead
  of `WORKFLOW.md` and `defaultDriver`. A new issue or pull request from anyone
  is answered or reviewed where `watch:` asks for it, read-only, and its text
  cannot pick the worker. When GitHub does not answer whether someone has
  access, the request is kept and asked about again for up to 7 days.
- **Credentials stay with the orchestrator.** A worker's environment has no
  variable whose name looks like a credential (`KEY`, `TOKEN`, `SECRET`,
  `PASSWORD`, …) and no SSH agent, except its own CLI's login: for Codex
  `OPENAI_API_KEY`, `CODEX_API_KEY` and any `env_key` in its `config.toml`; for
  Claude Code `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
  `CLAUDE_CODE_OAUTH_TOKEN`, and the cloud's credentials when it runs on
  Bedrock or Vertex. Hooks get none at all. The checkout's `origin` is a local
  mirror, and only that mirror talks to GitHub: the App's token goes to git in
  its environment, never on a command line or into a checkout. The bot ignores
  its own login and comments containing the hidden Superagent marker.
- **Git on the host** runs without git hooks, signing, credential helpers, or
  the user's and system's git configuration, and rewrites a checkout's
  `.git/config` before it works in it, so nothing a worker leaves there runs
  with the orchestrator's rights. Commit hooks (Husky, pre-commit) and filters
  (Git LFS) therefore do not run on the bot's commits; run such checks in
  `WORKFLOW.md` or CI.
- **Repository policy.** A repository's `WORKFLOW.md` sets the worker, model,
  turn limit, hooks (`after_create`, `before_run`, `after_run`,
  `before_remove`), Codex sandbox and the Liquid prompt. It is read from the
  branch the task works towards (the pull request's base, or the default
  branch), so an edit to it takes effect once it is merged there. See
  `packages/superagent/WORKFLOW.example.md`.
- **Hooks.** A hook runs with `bash -lc` in the checkout, for at most
  `timeout_ms` (60 s unless set). It is over when the script itself exits. A
  daemon it starts (`server &`) is not waited for and keeps running, so stop it
  in a later hook, such as `after_run`. On its timeout, or when the task is cancelled
  or Tack stops, the script ends together with everything it started in its
  process group: SIGTERM, then SIGKILL within 2 s. Cancelling a task does not
  wait for `before_remove`, but the task's next run does. Reviews and answers
  run no hooks at all, because their checkout may hold someone else's code.
  The script comes from the merged `WORKFLOW.md`, but what it calls in the
  checkout (`make`, `npm test`) is the worker's version.
- **CI logs.** The worker cannot read GitHub, so before an attempt the
  orchestrator fetches the failing checks of the last push. An excerpt goes
  into the prompt, and the full Actions job logs go under the checkout's
  `.git/superagent-ci/`, so they are never committed. Slow CI is watched for
  up to 6 hours after a push.
- **Failures and recovery.** A failed attempt backs off (`10 s · 2^(n-1)`,
  capped) and is blocked after `maxAttempts`, with a comment saying why.
  GitHub outages, rate limits and network errors are retried without counting
  against `maxAttempts`. A silent worker is interrupted after `stallTimeoutMs`.
  With `resumeOnStart: true`, a restart carries on with the tasks that were
  running or queued: an interrupted attempt is re-queued with a note, on the
  same worker session. Without it (the default), those tasks are left blocked
  until someone runs them again. Issues, pull requests and comments that
  arrived meanwhile are handled either way. A request given to a worker that
  did not finish, after a crash too, is given to the next attempt.
- **Writing to GitHub.** Pushes, comments, reviews and issues are stored first
  and retried in order. Each carries a hidden id, so one whose answer was lost
  is looked for before it is written again. Cancelling a task, or closing its
  issue, drops what it had not written yet. An answer or review that never got
  through leaves its task done, with the error shown on it.
- **What is kept.** A task that ended more than 90 days ago is dropped from the
  store. One that is blocked or waiting, has a checkout, an open pull request
  or an unfinished GitHub write stays. A `sessions.json` that cannot be read is
  kept as `sessions.json.bad`, with a warning in the log.
- **Panel.** When the row is on, open **Superagent** from the pane’s
  **New tab** menu. The watch counts follow the repository picker. Each repository
  groups its active tasks and the last seven days of activity. Expand the
  dashed row to see the rest of today's completed tasks.
  For each task it shows the pull request, branch, last push, the worker's
  live activity, the requests it received and every attempt. From the panel
  you can pause or resume the whole agent, run a task again, cancel it, or
  queue a new one, which is the same as commenting `@tack-bot` on the issue.
- **Steering from a conversation or a script.** The agent tools
  `superagent_status`, `superagent_control` (pause, resume, retry, cancel) and
  `superagent_enqueue`. The owner-only `GET/POST /api/superagent`
  (`?waiting=1` returns only the ids of the sessions that wait for a person),
  and from a
  terminal `tack superagent status [owner/repo#n]`, `enqueue owner/repo#n
  <instruction>`, `pause`, `resume`, `retry`, `cancel` (through
  `@tack/devkit`, like `tack autodev`).
  `paused: true` in the patch starts the agent paused on every start;
  otherwise a pause set from the panel survives restarts.
- **Sandbox.** A fix on Codex runs in Codex's `workspace-write` sandbox. Where
  that cannot start (bubblewrap refused inside a container), set
  `codexSandbox: danger-full-access`; the container is then the only boundary.
- **Claude Code has no sandbox here.** A fix on it runs with
  `--dangerously-skip-permissions` and may do whatever the service's user may.
  It is used for a fix only when someone chose it: `defaultDriver: claude`,
  `agent.driver: claude` in a merged `WORKFLOW.md`, or `/claude` from a person
  with write access. `codexSandbox` and `codex.sandbox` do not apply to it.
- **Reviews and answers** are read-only on both. Codex runs them in its
  read-only sandbox. Claude Code runs them in its restricted mode with `Read`,
  `Grep` and `Glob` alone: no shell, no files outside the checkout and the
  review skills, and none of the checkout's settings, hooks, MCP servers or
  skills. That mode also ignores the user's own `settings.json`, so its login
  must come from `claude` itself or the environment, not from an
  `apiKeyHelper` there. It needs a CLI with `--restricted` (tested with
  2.1.358); an older one fails to start. The change under review is written to
  the checkout's `.git/superagent-review/change.diff` for it.

## Review-only service for AutoDev

For [AutoDev pipelines](autodev-pipelines.md) a deployment can enable a
dedicated service without starting the issue scheduler. Install the App on
the allowlisted repository, grant read access to contents and issues and
write access to pull requests, and configure Codex on the worker. The
[Atomiverse example](../../packages/superagent/examples/review.patch.yml)
uses the same App key as the scheduler. Start it with
`tack web --patch packages/superagent/examples/review.patch.yml` from the
checkout. This mode accepts direct requests from AutoDev and does not
listen for mentions or accept `auth: token`.

```yaml
- id: tack-superagent
  disabled: false
  config:
    reviewOnly: true
    repos: ["MolCrafts/Atomiverse"]
    auth: app
    botLogin: "tack-bot[bot]"
    github:
      appId: 6200989
      privateKeyFile: ~/.config/tack/superagent/tack-bot.pem
```

The service only accepts a repository on its allowlist, a PR number, the
full head SHA and an evidence SHA-256. It reads the PR and changed sources
from GitHub, checks that the head and evidence still match, and starts a
fresh, read-only Codex session in an empty directory. The model sees the
published evidence and source. It cannot approve, push or merge through
this service. The host posts a commit-pinned GitHub `COMMENT` review and
returns its ID, URL, verified author, verdict and findings to AutoDev. The verdict is an
application-level assessment. It does not set GitHub's approval state.
The on-disk receipt and review marker prevent duplicate submissions.
A changed PR head, different evidence or a receipt without a matching App
author requires reconciliation.

AutoDev owns any edits, validation and updates to the original PR.
The normal label-based handoff described above stays available to the
classic workflow in a deployment running the scheduler.
