# Using Tack

## Usage

```sh
tack                     # help
tack run "task"          # answer one task and exit (`-` reads stdin)
tack web                 # serve Tack's DSH-based UI (`--port`, `--no-open` are DSH flags)
tack version             # Tack and runtime versions
tack doctor              # runtime, home, and profile state
tack doctor --dump-config
tack doctor --tools      # tools registered in a profile
tack check               # does each agent (model, subagents) answer?
tack run --attach "task" # run it on a running `tack web` instead (see Drive Tack from another agent)
tack agent <action>      # list, follow, answer and steer those sessions; jobs, tools (JSON, fixed exit codes)
tack mcp serve           # Tack as an MCP server for another agent (`claude mcp add tack -- tack mcp serve`)
tack lab plan ls|show|create|append   # molab Plans of this directory's workspace; they grow by segments

tack model                               # default model of each profile
tack model list [--provider <id>]        # providers and their models
tack model use <provider>/<model>        # switch the default (every profile)
tack provider add anthropic --api-key-env ANTHROPIC_API_KEY
tack provider add gw --api openai-completions --base-url https://gw/v1 --model m
printf %s "$KEY" | tack auth set ANTHROPIC_API_KEY
tack run --model openai/gpt-5 "task"     # another model for one run

tack plugin add <package|tarball|path>   # install into the default profile
tack plugin list | enable | disable | remove
tack plugin add <package> --profile supervise  # plugins for delegated execution

tack compute list                                  # jobs of Tack's plugins; clusters are set in molq, see Compute
tack tidy --dry-run                                # what Tack would clean up; see below
tack spur run --args-file args.json --follow   # a tack web session; see Spur
tack rein status                           # see Rein
```

Tack flags (`--profile`, `--patch`, `--model` for `run`) come first; the first
unrecognised token starts the app's own arguments, which are forwarded
verbatim (`tack run --help`, `tack web --port 0 --no-open`).

## Browser workspace

Use the sidebar to search session titles within your workspaces. A blue dot
marks a running plugin job. An amber dot marks a request for your input.
The folder button opens workspace management. The footer also opens Plugins,
Automation tasks and Settings.

A new session offers shortcuts for the views enabled in its profile. Use
**Open right sidebar** or **New tab** to add a view. Sessions with plugin jobs
open their corresponding tabs automatically. The tab menu also opens the
all-session panels for Spur, Rein, Taskforge and Compute.

**Fullscreen** keeps the composer below the canvas. Expand the reply line
to read the conversation. Use **Exit fullscreen** to return to the split view.

## Plugins

A Tack plugin is an npm package that declares a bundle layer and, optionally,
the Tack versions it supports:

```json
{
  "keywords": ["tack-plugin"],
  "tack": { "compat": ">=0.2.0 <1.0.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`tack plugin add|remove|enable|disable|list` manages them.

A plugin can also add commands to the CLI. Each declared command becomes
`tack <name>` while the plugin is installed in any profile (Tack's own
packages declare theirs the same way: `tack taskforge` comes from
`@tack/taskforge`):

```json
"tack": {
  "commands": { "echo": { "description": "print the words given", "module": "./command.js" } }
}
```

The module exports `run(argv, context)` and returns an exit code. Tack calls
it in its own process with everything after the name, including `--help`;
`context` holds `home` (the Tack home), `tackVersion`, `command`, and
`out`/`err` writers. Tack finds commands by reading manifests only, so
listing or parsing them boots nothing. A name must be lowercase words joined
by hyphens. A command that takes a Tack command's name (`run`, `web`,
`plugin`, ...), or that two plugins both declare, is not available;
`tack plugin add` and `tack plugin list` report this.

`examples/plugin-echo` is a complete plugin with one tool and one command.
Tack bundles its own package manager for plugin installs; nothing else needs
to be on `PATH`.

## MCP servers

Every profile connects to the MCP servers in `$TACK_HOME/mcp.json`; their
tools reach the agent as `mcp__<server>__<tool>`. `@tack/mcp` runs each one
through DSH's own MCP client (`@deepseek-ai/dsh-mcp-client`), which handles
the connection, reconnects and tool-list changes. A command runs over stdio; a
URL is a streamable HTTP endpoint.

```bash
tack mcp add github --env-credential GITHUB_PERSONAL_ACCESS_TOKEN=GITHUB_TOKEN \
  -- npx -y @modelcontextprotocol/server-github
printf %s "$TOKEN" | tack auth set GITHUB_TOKEN
tack mcp add docs --url https://example.org/mcp --bearer-file ~/.keys/docs
tack mcp list                 # servers and whether their keys are available
tack mcp disable docs         # keep it, connect nothing; `enable` / `remove`
```

Keys are references, never values in the file: `--env-credential` /
`--header-credential` / `--bearer-credential` read Tack's credential store
(`tack auth set`), `--env-file` / `--header-file` / `--bearer-file` read a key
file (absolute or `~/`). Plain `--env` / `--header` values are for non-secrets.
Keys are read when a host boots, so restart a running `tack web` after a change.
A server whose key is missing is skipped with a warning; a server that cannot
connect does not hold up the others. `tack doctor --tools` lists the tools a
profile gets, MCP tools included.

## Environment

| Variable | Meaning |
| --- | --- |
| `TACK_HOME` | Tack home; profiles, sessions, and settings live here. Default `~/.tack`. |
| `DEEPSEEK_API_KEY` | Only for a DeepSeek route added back by hand; the agent runs on Codex or Claude Code logins. `tack auth set` stores keys in `$TACK_HOME`. |
| `DEEPSEEK_BASE_URL` | Optional provider base URL. |

A `.env` file in the working directory or in `$TACK_HOME` is also read.

<a id="disk"></a>
## What Tack leaves on disk

Tack writes to a project's `.tack/` (which git ignores), to `/tmp`, and to
`$TACK_HOME`; research records and Taskforge's tasks go in the molab workspace. `tack web` removes what is old when it starts and
every six hours, over every project in its workspace list. Ages count from the
last change of anything inside, looked up again right before a directory goes;
what Tack cannot read, a link, and another user's directory stay.

| What | Kept |
| --- | --- |
| `.tack/.molq/jobs/` what a job itself wrote in its directory | 7 days, and never while Tack's compute ledger has the job open; molq removes its own files when the job ends |
| `.tack/worktrees/`, `.tack/spur/worktrees/<project>/`, `.tack/hone/worktrees/<run>/` | spur removes the worktree of an item at its merge, [hone](hone.md) all of a run at its end; that of one that failed or was cut off stays 7 idle days; the branch always stays. Never one with uncommitted work, with commits on no branch, or with files git ignores that no build or tool makes again (caches, `build/`, `node_modules/` and the like do not count); `tack tidy` says which and why |
| `.tack/spur/evidence/` | one archive per item after 2 idle days, removed after 30 |
| `.tack/spur/backlog.git` ([a shared backlog](spur.md#backlog)) | kept: one small repository with who has which item; what others gave up goes from it with each run |
| `.tack/spur/areas/` ([area briefs](spur.md#what-an-agent-knows)) | kept: one file per area, at most 10,000 characters |
| `.tack/hone/runs/<run>/` ([Hone](hone.md)) | 30 days: the locked verifier, the board, a patch of each candidate |
| `.tack/tmp/` | 2 days |
| `projects/taskforge/work/<batch>/<item>/<task>/`: `work/validation-archive/`, `work/scales/`, `atif/vN/trajectories.zip` ([Taskforge](../../packages/taskforge/README.md)) | 30 days after the task's delivery; a task not delivered keeps them, and the rest of a task always stays |
| `/tmp/tack-work/<target>-<checkout key>/<slug>/` (builds) | gone when the item ends; else 2 days, and 100 GiB in all |
| Tack's own temporary directories in `/tmp` | 1 day |
| `$TACK_HOME/spur/journals/`, `load/` | 7 days. One hard link per pending [chief change](spur.md#chief-change) keeps its latest journal until resolved |
| `$TACK_HOME/question/jobs/`, `notices/` | 90 days, once the job is settled or the notice delivered, and its task is delivered or gone |
| `$TACK_HOME/tack-main/sessions.json` | one entry per session; the main harness drops entries unused for 60 days itself |
| `$TACK_HOME/footage.db` ([Footage](footage.md)) | 7 days, and 50 MB in all; a session, run or agent stays while a kept call belongs to it |
| `$TACK_HOME/storages/research_executions/` ([Research](research.md)) | every unfinished execution and the last 2,000 finished ones |
| Rein's checkouts, `projects/rein/work/<owner>__<name>/<number>/` ([Rein](rein.md)) | the bot's; gone when the task ends |
| `projects/rein/work/<owner>__<name>/mirror.git`, `projects/rein/experiments/` | kept: one mirror per repository served, and the run records |
| `$TACK_HOME/rein/sessions.json` | kept: one line per task of the bot |

`tack tidy [<project>...]` does it at once; `--dry-run` makes the same checks and only lists.
