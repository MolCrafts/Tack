# Rein

Rein reads. It reviews changes and answers questions about code; it edits no
file, pushes nothing, opens no pull request and merges nothing. Writing is
[Spur](spur.md)'s work, or that of the agent you talk to.

There are two ways to ask it:

| | Who asks | What it needs |
|---|---|---|
| Inside Tack, always on | a conversation, through `subagent_rein`; Spur, before its chief changes Spur itself | nothing: no GitHub App, no key of its own |
| The GitHub bot, off by default | people who mention it on an issue or a pull request | a GitHub App and a deployment patch |

Both reach the same subagent. The row `subagent-rein` in
`packages/rein/cordis.patch.yml` is Tack's Codex provider (`@tack/codex`)
under the name `rein`, and its `instructions` say who Rein is and how it
reviews. DSH starts, shows and closes it like any other
[subagent](subagents.md), as a child of the session that asked.

**Who gets a session.** A call inside Tack opens none: the reviewer is a child
of the session the Spur run or the conversation already has. Only the bot opens
sessions, one per issue or pull request, because a request from GitHub comes
from none.

**Its settings** are the provider's:

```yaml
- id: subagent-rein
  config:
    model: gpt-6.3-astra
    effort: high
```

Inside Tack, Rein runs in Codex's `read-only` sandbox. Where Spur's row says
`sandboxReaders: false`, what Spur asks of it runs with the row's `permissionMode` instead, by default `never`:
Codex's own configured sandbox, the same as Spur's workers. So they can build and
run tests in a temporary directory where that sandbox lets it, and where Codex
is configured without a sandbox only its instructions keep it from writing. The
bot's readers always run in Codex's `read-only` sandbox, whatever the row or
the machine's Codex configuration says.

## Rein and Spur

Spur's items are reviewed by an agent of its own, which also runs the tests. It asks Rein
where nothing may be run or changed: before the [chief of staff](spur.md#chief-change) changes Spur itself, Rein
reads the exact commit in the local repository, and only what it approves lands. GitHub has no part in it.

A run with `chief_change` that finds no provider `rein` says so when it starts. No other run needs it.

## The GitHub bot

Someone with write access writes `@mokoton <question>` on an issue or a pull
request. The bot reacts 👀, checks the code out, has Rein read it and posts the
answer as a comment. When the request on a pull request asks for a review
("review", "审阅"), it posts a review of the commit it read, always as a
comment and never as an approval or a request for changes.

**Switching it on.** Its settings stand under `bot:`; see
`packages/rein/examples/bot.patch.yml`.

```yaml
- id: tack-rein
  config:
    bot:
      enabled: true
      repos: [your-org/your-repo]     # []: every repository the App is installed on
      trigger: "@mokoton"
      botLogin: "mokoton[bot]"
      github:
        appId: 6200989
        privateKeyFile: ~/.config/tack/rein/mokoton.pem
```

```sh
tack web --patch bot.patch.yml
```

It needs `tack web`: a headless host opens no sessions.

**App identity.** Create a GitHub App with read and write access to issues and
pull requests and read access to contents and metadata, and install it on the
repositories. The example uses MolCrafts' App. For another one, set
`github.appId`, `botLogin` (`<slug>[bot]`) and `trigger` together.

Store the App's PEM file outside the checkout with mode 600. It is read
whenever a token is refreshed. What the patch does not name
(`REIN_GITHUB_APP_ID`, `REIN_GITHUB_PRIVATE_KEY`, `REIN_GITHUB_WEBHOOK_SECRET`)
comes from Tack's credential store.

The bot checks the installation's App slug before it asks for a token, and
after each write the login GitHub returns and, for a review, the commit.
`auth: token` is for development: it needs explicit `repos` and covers reads
and git only; writes still go through the App.

**What a repository asks it to watch.** `WORKFLOW.md` on the default branch may
ask for more than answers to mentions:

```yaml
watch:
  issues: true            # answer each new issue once
  pull_requests: true     # review the new commits of every open pull request that is no draft
```

Only polling finds these. With `pollIntervalMs: 0` a repository that sets them
gets a warning in the log and in the panel.

**Where to run it.** Give each repository to exactly one `tack web`: two that
poll the same one both answer. The machine must let Codex's sandbox start; in a
container without user namespaces the readers could run no command, so they are
not started and the error says why.

- **Intake.** Polling needs no public URL. A webhook at `webhookPath` (HMAC
  with `github.webhookSecretFile`) is faster. Both produce the same ids, so
  nothing is taken twice.
- **Who may direct it.** Only people with write access; everyone else's
  mentions are ignored. What strangers write in an issue or a pull request is
  what Rein reads about, and gives it no instructions. When GitHub does not
  answer whether someone has access, the request is kept and asked about again
  for up to 7 days.
- **Credentials.** The App's token goes to git in its environment, never on a
  command line or into a checkout. A checkout's `origin` is a local mirror. Git
  on the host runs without hooks, credential helpers or the user's
  configuration.
- **Failures.** A failed attempt backs off and is blocked after `maxAttempts`
  (unrecoverable environment errors such as expired login, exhausted quota or
  a full disk block at once). The comment says that it did not finish; the
  reason is in the panel, because it may name files of this machine. GitHub
  outages do not count. A reader that is silent for `stallTimeoutMs` (extended
  while a command is running) is stopped and tried again.
- **Restarts.** With `resumeOnStart: true` unfinished tasks go on; by default
  they wait, blocked, until someone runs them again. Requests that came in
  meanwhile are handled either way.
- **Writing to GitHub.** Comments and reviews are stored first and sent in
  order. Each carries a hidden id, so one whose answer was lost is looked for
  before it is written again.
- **Where things are.** Mirrors, checkouts and records go to `projects/rein/`
  in the DSH workspace cloned from the repository, else in the first workspace.
  They are in molab's format, so `molab serve` shows every task. A checkout goes
  when its task ends. A task that ended more than 90 days ago is dropped.
- **Panel.** Open **Rein** from the pane's **New tab** menu: health,
  repositories, tasks and what each reader is doing. Pause, run again, cancel,
  or ask on an issue, which is the same as mentioning the bot there.
- **Tools and terminal,** while the bot is on: `rein_status`, `rein_control`
  (pause, resume, retry, cancel), `rein_enqueue`; the owner-only
  `GET/POST /api/rein`; and `tack rein status [owner/repo#n]`,
  `enqueue owner/repo#n <question>`, `pause`, `resume`, `retry`, `cancel`.

## From the version that wrote code

Rein used to fix CI, push branches, open pull requests and merge them. Spur
writes now, and Rein does none of that.

- The bot's settings stood directly under `config:`. Move them under
  `config.bot:` and add `enabled: true`. What is left at the top has no effect,
  and the log names it.
- Gone, and refused under `bot:`: `defaultDriver`, `codexCommand`,
  `claudeCommand`, `codexSandbox`, `label` and `branchPrefix`. Gone with them:
  `reviewOnly`, `/codex` and `/claude` in a request, and `handoff_label` of
  Spur. Rein runs on Codex, whose sandbox can hold the bot's readers to
  reading.
- Of `WORKFLOW.md` only `watch.issues` and `watch.pull_requests` are read.
- The old bot's tasks are not carried over. Pull requests it opened stay as
  they are, for a person or Spur to finish.
