# Compute

Tack has one route to compute, `@tack/compute` (in the `web` and `research`
profiles): molq submits every job to a registered cluster (one is the default), and one
ledger in `tack web` records it. Every job belongs to a session.

Opening a session opens its Tack tasks: every Tack plugin task is a
background job its session owns, the `tackTasks` session projection
(@tack/ui) lists them from the session's own log, and the browser opens the
matching right-sidebar tab (Compute, Autodev) when the session comes on
screen. Pick a job and open its inspector for resource requests, scheduler
details, staged results and output. You can cancel a live job or delete a
finished ledger entry while keeping its results.
The tabs, Autodev panel and `tack` commands all read the
same backend in `tack web`; the autodev board is kept in
`$TACK_HOME/autodev/board.json` across restarts.

```bash
tack compute register --definition ~/.tack/molq/lavas-cluster.json --molq <path to molq>
```

registers the cluster once in molq's global registry
(`~/.molcrafts/molq/registry.db`; every session and process sees it). It
updates the cluster instead when it already exists, and makes it Tack's
cluster in `$TACK_HOME/compute.json`. That file is the only compute
configuration: `molq`, `cluster`, `defaultImage`, `runRoot` (run directories,
under the cluster's shared roots), `env` / `envFiles` (scheduler keys for
molq), `pollMs`, `maxLive` (most jobs submitted and unfinished at once, by
cluster name, e.g. `{"lavas-gpu": 16}`: further ones wait in Tack, oldest
first, and count as `queued`; `tack compute run` is not held back).

`tack compute register --extra --definition testbox.json` adds a second cluster
and keeps the default; a job goes there with `--cluster testbox` (`cluster` in
`compute_submit`). A cluster with molq's `shell` scheduler is a plain machine
reached over SSH: its jobs take no image and no mounts, start in `--cwd`, and
share the machine by the CPUs and memory they ask for when the definition
declares a `capacity`.

```bash
tack compute run --cluster testbox --cpus 32 -- cmake --build /tmp/build --parallel 32
```

runs one command on such a machine as if it ran here: it starts in the current
directory (on storage both machines mount), with this shell's environment
except secrets and what describes this machine, reads this stdin, streams its
output, passes on Ctrl-C and returns its exit code. It is over when the caller
is, so it is not in the ledger.

- **Agents** call `compute_submit` (argv, image, read-only mounts, GPUs, CPUs,
  memory, time limit, or a full molq spec), `compute_status`,
  `compute_cancel` and `compute_logs`. The job belongs to the calling session
  and appears in its Jobs control as a background job: `job_wait` waits for
  it, `job_output` follows it, and the session is told when it ends.
- **Terminals and shell-only workers** run `tack compute submit --label … [--gpus
  N --mount src:dst …] -- <argv>`, `list`, `status`, `wait`, `logs`, `cancel`
  against the same ledger (starting `tack web` when none answers);
  `delete <job…>` or `delete --session <id>` removes finished jobs from it
  (their staged results stay; the Compute tab's Delete does the same). `wait`
  returns as soon as the job ends (exit 0 completed, 1 failed, cancelled or
  lost, 3 when `--timeout` seconds pass first). `list --json` has of each
  job's spec only its `resources`; `status <job> --json` has all of it. A job
  belongs to `--session`, else `$TACK_SESSION_ID` (Tack sets it for Codex
  workers), else a new session titled `Compute: <label>` in the current
  directory.
- The ledger (DSH storage domain `compute`, a file per job under
  `$TACK_HOME/storages/compute/`) survives restarts: unfinished jobs
  are polled again and carried in their sessions again, and one that was on its
  way to molq is handed over again with the same request key, which molq
  submits at most once. The first start copies the jobs of the older single file,
  `$TACK_HOME/storages/compute.json`, and leaves that file alone. Output is staged back
  to `<run root>/<job>/.molq/jobs/<run>/` (`stdout`, `stderr`, and whatever the
  job wrote there). `tack compute logs` reads it when the cluster serves no
  live logs.
