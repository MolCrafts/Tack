# Hone

Hone makes one component faster without losing accuracy. Agents change the
code, several at the same time where it is uncertain which way is right, and a verifier that no agent can
change judges each version. The design follows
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
2. Each round a scout, in a checkout that is thrown away, finds where the time goes and names what to do:
   one approach if that is clear. Only if it cannot tell which way is right does it name several, up to `--agents`.
3. Each agent tries one approach in its own worktree and commits. All read and
   fill one board: what worked, what failed, what the verifier said.
4. The agent runs the verifier on its final commit, once (`judge.sh` in the run's records). Hone takes that
   result and runs nothing again.
5. If it gained, another agent reads the change ([below](#a-gain-for-everyone)). An agent refused
   by the verifier or the reviewer is told why and may repair it twice, in the same conversation.
   What stays refused is kept as a version that is not taken: a dashed line in the chart, with the reason on a click.
6. The best version is where the next round begins. What else gained stays on the board, and the next scout may
   bring it in as an approach.

A run ends after its rounds (6) or hours (24), or when two rounds in a row gain
less than 1%. The result is the branch `hone/<run>/best`. Hone merges
and pushes nothing.

`pause` holds a run before its next round, `finish` ends it after this one, and `stop`
ends it now. `resume` also carries on a run that was stopped, failed or ended, from its best version.
A run that was cut off with Tack goes on by itself when `tack web` starts again; the round it was in is lost,
its versions, board and patches are not.

`resume` may change who works from then on, and how long; the record of the run goes on:

```sh
tack hone resume <run> --provider claude-code --model claude-opus-5-6 --effort high --rounds 12
```

`--rounds` is how many there are in all, `--notes` replaces the notes.

## Where the time goes

`--profile "<command>"` lets each round begin with a measurement and not with a guess. Hone runs the command in
the project before the scout starts; `HONE_CANDIDATE_CWD` is a checkout of the best version. Its last line on
stdout says, for every system, where the time of a step goes in that version and in the reference:

```json
{"systems": [{"name": "dhfr", "step": {"ours": 254.3, "reference": 155.0},
              "stages": [{"name": "pair forces", "ours": 65.6, "reference": 40.1}]}]}
```

The stages are put in the order of what each loses against the reference. The scout gets the table, works on
the stage at the top, and has to find out why the reference needs less there; it takes a lower one only if it
shows with numbers that the one above cannot be made faster now. The panel shows the same table.
`tack hone resume <run> --profile …` adds it to a run that exists. A commit is profiled once; if the
command fails, the log says why and the scout looks for itself.

## A gain for everyone

A test shows only what its inputs show. An engine that computes half of a
symmetric system and mirrors the rest passes every test on symmetric systems. So:

- **A reviewer.** An agent that did not write the change reads it and asks what it no longer computes, on what
  assumption, and where the code checks that. It refuses branches on a size, a system or a device model, and
  constants that only fit the test. It runs no tests, and faults that no real simulation meets do not count.
- **No system pays for another.** A version that is more than 2% slower on any system is refused.

## The verifier

`--verifier-dir` is copied when the run starts, and its files are hashed
(SHA-256) before and after each use. A run whose verifier changed ends. The
command runs in that copy, with

- `HONE_CANDIDATE_CWD`: a clean checkout of the version to judge;
- `HONE_CANDIDATE_COMMIT`: its commit.

Its last line on stdout is JSON:

```json
{"ok": true,
 "systems": [{"name": "dhfr", "atoms": 23558, "ratio": 3.4}],
 "checks": [{"name": "dhfr force", "marginPct": 62, "ok": true, "detail": "2.9e-4 of 4.7e-4"}]}
```

`ratio` is the speed against the reference, timed on the same device. Each system
is told by itself, and a run goes on while any of them gains. Only to pick the version the next round begins at,
Hone takes the one with the highest geometric mean gain of those that are slower on no system: so the systems of a run
are sizes of one workload, and another feature gets a run of its own. `marginPct` is how much of the limit is
used. A version counts only with exit code 0, `ok`, at least one system and
one check, and no failed check. Agents cannot report a speed.

The copy and its hash catch a changed verifier, not a clever shortcut; that is the reviewer's work. When you
find one that passed both, lock a stricter verifier in the panel: the best
version is judged again before anything is built on it.

## On disk

Everything is in the project's `.tack/hone/`:

| Where | What |
| --- | --- |
| `worktrees/<run>/` | one worktree per agent, removed with its branch when the agent ends; all of them when the run ends, is stopped, or was cut off |
| `runs/<run>/` | the locked verifier, `board.md`, `log.jsonl` (what the agents said while they worked; the panel shows it), and `<name>.patch`: the change of every candidate, uncommitted work included; [30 days](usage.md#disk) |

The list of runs is `$TACK_HOME/hone/runs.json`.
