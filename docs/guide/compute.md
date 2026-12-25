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
configuration: `molq`, `cluster`, `defaultImage`, `env` / `envFiles` (scheduler keys for
molq), `pollMs`, `maxLive` (most jobs submitted and unfinished at once, by
cluster name, e.g. `{"lavas-gpu": 16}`: further ones wait in Tack, oldest
first, and count as `queued`; it holds back only what Tack's plugins submit).

`tack compute register --extra --definition testbox.json` adds a second cluster
and keeps the default. A cluster with molq's `shell` scheduler is a plain
machine reached over SSH: its jobs take no image and no mounts, and queue for
the CPUs and memory they ask for when the definition declares a `capacity`.

**Jobs are submitted with molq, and with nothing else.** `tack web` keeps one
`molq serve` running, which alone holds the scheduler keys, and writes its
address and token to `$TACK_HOME/molq.json` (mode 600). Any shell submits
through it, agents included:

```bash
M="molq --config ~/.tack/molq.json"
$M job submit testbox --project-root "$PWD/.tack" --cpus-per-task 8 -- bash -c "cd $PWD && make -j8"
$M job wait --ref '<.result.ref of the answer>'
```

A job with an image takes a spec, on stdin: `--spec @- <<'EOF' … EOF`. There is
no script file and no job directory to make. Agents read the exact commands,
clusters and default image from the `compute_guide` tool; autodev's workers have
them in their instructions. These jobs are molq's: see them with `molq job list
<cluster> --project-root <project>/.tack`.

**Output** is in `<project>/.tack/.molq/jobs/<run>/` (git ignores `.tack/`; the
project must lie under the cluster's shared roots) and is removed three days
after the job ended, sooner when a project has more than 500 finished jobs.

**The ledger** (DSH storage domain `compute`, one file,
`$TACK_HOME/storages/compute.json`) has the jobs Tack's own plugins submit
through molq (taskforge, autodev's independent checks): every unfinished one and
the last 2,000 finished ones, each carried in its session as a background job.
The Compute tab, `compute_status`, `compute_cancel`, `compute_logs` and `tack
compute list | status | cancel | delete | logs` read it. After a restart
unfinished jobs are polled again, and one that was on its way to molq is handed
over again with the same request key, which molq submits at most once.
