# Footage

Footage records who called what in Tack: every agent, every plugin tool, every
command and file change inside an agent, every job. It is on in every profile.
`tack web` shows the record in the Footage tab of a session, and for all
sessions of the last day through the tab's menu (*All Footage sessions*).

The tab has three views. The menu above them picks a run, or everything in the
session; the latest run comes first.

- **Swarm**: one dot for each agent, or for the work item it works for, in the
  step it is at. The headline names what is going on: with three or more
  waiting at a step, and more than work there, *Merge holds everyone up: 1
  working, 31 waiting*. The band between two steps is as wide as what went
  through; a dashed line leads back to where work was sent back to. Below, how
  many agents were busy over the time, against the places the run has. Point at
  a dot for its name and state, click it for its story. Ten thousand agents are
  still one dot each.
- **Calls**: a row for each plugin and for commands, file changes and jobs. A
  line is a call (or several in the same moment), its red part is what failed.
  A plugin whose tools could be called and were not says *nobody called it*.
- **One agent**: what called it, up to the conversation; its steps, with the
  time it waited between them; and its commands, file changes, jobs and
  subagents on the same time line. What went on at the same time lies in rows of
  its own, so a command that hung does not hide the others.

## What is recorded

One file, `$TACK_HOME/footage.db` (SQLite, readable by its owner only), however
many agents there are; while Tack runs, SQLite's own `-wal` and `-shm` files lie
beside it. It gets no bigger than 50 MB and no older than 7 days: the oldest
calls go first, and the space goes back to the disk. A session, run, agent or
item stays as long as a call kept belongs to it. This is done when the file is
opened, every hour, and after every 20,000 calls. To change that, in a patch
layer:

```yaml
- id: tack-footage
  config:
    maxMb: 500
    days: 90
```

A row has a kind, a name, a plugin, the agent, session, run and item it belongs
to, a step, a start, a duration and an outcome. It never has arguments,
prompts, answers, paths, file contents or environment values: of a command only
the name of its program is kept. Delete the file while Tack is stopped to start
over.

What it cannot see: the commands of DSH's own Claude Code subagent, of which DSH
tells only the start and the end. A job a worker submits with molq shows as the
moment of its submission; jobs of Tack's own plugins show with their whole
duration. Commands the superagent's workers ran have no duration.

## For plugins

DSH's tool calls and subagents are heard by themselves. For what happens inside
an agent your plugin drives, call `report()` of `@tack/devkit` when it starts
and when it is over:

```ts
import { commandOf, report } from "@tack/devkit";

report({ id: "build-7", kind: "agent", name: "build", plugin: "mine", session, step: "Build" });
report({ id: "build-7/1", agent: "build-7", ...commandOf("cargo test") });
report({ id: "build-7/1", agent: "build-7", ...commandOf("cargo test"), outcome: "ok" });
report({ id: "build-7", kind: "agent", outcome: "ok" });
```

Without Footage, a report costs nothing.
