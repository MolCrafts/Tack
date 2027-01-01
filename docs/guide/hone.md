# Hone

Hone makes one component faster without losing accuracy. A swarm of agents
tries different approaches at the same time, and a verifier that no agent can
change judges each one. The design follows
[arXiv:2612.15283](https://arxiv.org/abs/2612.15283).

```sh
tack hone start md/engine --verifier-dir bench/verifier --verifier "python3 verify.py" \
  --agents 4 --rounds 6 --notes "how to build, test and time here"
tack hone status <run>
```

It needs `tack web`, whose Hone panel shows the same. An agent in a session
starts a run with the tool `hone_run`.

## A run

1. The verifier judges the commit the run begins at. If that does not pass,
   the run ends.
2. Each round a scout, which may only read, finds where the time goes and names as many
   approaches as there are agents. They have to differ in kind.
3. Each agent tries one approach in its own worktree and commits. All read and
   fill one board: what worked, what failed, what the verifier said.
4. Another agent reviews each commit, before it is timed ([below](#a-gain-for-everyone)).
5. The verifier judges commits one at a time, each in a clean checkout. An agent refused
   by the reviewer or the verifier is told why and may repair it twice, in the same conversation.
6. If several approaches gained, one more agent combines them; its commit is reviewed and judged too.
7. The best version is where the next round begins. The last one is judged at full length.

A run ends after its rounds (6) or hours (24), or when two rounds in a row gain
less than 1%. The result is the branch `hone/<run>/best`. Hone merges
and pushes nothing.

`pause` holds a run before its next round, `finish` ends it after this one, and `stop`
ends it now. `resume` also carries on a run that was stopped, failed, or was cut off
with Tack, from its best version.

## A gain for everyone

A test shows only what its inputs show. An engine that computes half of a
symmetric system and mirrors the rest passes every test on symmetric systems. So:

- **Review first.** An agent that did not write the change lists the work it no longer does,
  the assumption behind each piece, and the line that checks it. Then it tries to break the assumption on
  small inputs, for example with one atom displaced, and compares with the version
  before. It also refuses branches on a size, a system or a device model, and constants that only fit the
  test. This takes minutes and no turn at the verifier.
- **No system pays for another.** A version that is more than 2% slower on any system is refused.
- **The holdout.** The start and the last version are judged at full length, with systems the
  agents do not tune on and a second device. The holdout needs at least half of the gain (on a log
  scale), or the next best version takes its place.

A run does not begin if the full judgement has no holdout. Where there is no second device, say why with
`--one-device`; the run records it.

## The verifier

`--verifier-dir` is copied when the run starts, and its files are hashed
(SHA-256) before and after each use. A run whose verifier changed ends. The
command runs in that copy, with

- `HONE_CANDIDATE_CWD`: a clean checkout of the version to judge;
- `HONE_CANDIDATE_COMMIT`: its commit;
- `HONE_STAGE`: `quick` for a candidate, `full` for the start and the last version.

Its last line on stdout is JSON:

```json
{"ok": true,
 "systems": [{"name": "dhfr", "atoms": 23558, "ratio": 3.4}],
 "checks": [{"name": "dhfr force", "marginPct": 62, "ok": true, "detail": "2.9e-4 of 4.7e-4"}]}
```

In the `full` stage some systems have `"holdout": true`, and at least one of those a `"device"`. They
do not count in the score.

`ratio` is the speed against the reference, timed on the same device; the score
is the geometric mean over the systems. `marginPct` is how much of the limit is
used. A version counts only with exit code 0, `ok`, at least one system and
one check, and no failed check. Agents cannot report a score.

The copy and its hash catch a changed verifier, not a clever shortcut; that is the reviewer's work. When you
find one that passed both, lock a stricter verifier in the panel: the best
version is judged again before anything is built on it.

## On disk

Everything is in the project's `.tack/hone/`:

| Where | What |
| --- | --- |
| `worktrees/<run>/` | one worktree per agent, removed with its branch when the agent ends; all of them when the run ends, is stopped, or was cut off |
| `runs/<run>/` | the locked verifier, `board.md`, and `<name>.patch`: the change of every candidate, uncommitted work included; [30 days](usage.md#disk) |

The list of runs is `$TACK_HOME/hone/runs.json`.
