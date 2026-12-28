# Compute

Tack has one route to compute, `@tack/compute` (in the `web` and `research`
profiles): molq submits every job, and one ledger in `tack web` records it. Every job belongs to a session.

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

## Clusters, budgets and accounts are molq's

Tack knows no cluster. Which clusters there are, how many GPUs jobs may use at
once, and which account a project's jobs run on is written down once per
machine, in molq, and holds for everybody who submits there: agents, Tack's
plugins and you.

```bash
molq cluster register --definition @cluster.json                                   # a cluster
molq rpc config.set --params '{"key":"default_cluster","value":"gpu-cluster"}'     # where a job goes that names none
molq rpc config.set --params '{"key":"gpu_budget","value":1}'                      # GPU jobs run one after another
molq project set gpu-cluster ~/work/repo --account chem --note "paid by grant 42"  # a project's account
molq preset set one-gpu --value '{"resources": {...}, "note": "when to use it"}'   # a named request
```

A job without room under `gpu_budget` or `cpu_budget` is `queued` in molq
(`MOLQ_WAITING`) and starts when an earlier one ends. molq's own documentation
(`docs/configuration.md` there) has the details.

Tack's optional `$TACK_HOME/compute.json` holds only `molq` (its
path, if it is not on `PATH`) and `pollMs`; anything else in it is refused.

**Jobs are submitted with molq, and with nothing else**, agents included:

```bash
molq job submit <cluster> --project-root "$PWD/.tack" --cpus-per-task 8 -- bash -c "cd $PWD && make -j8"
molq job wait --ref '<.result.ref of the answer>'
```

When molq's configuration names a shared service (`serve` and `client` in
`~/.molcrafts/molq/config.json`), `tack web` keeps `molq serve` running. Only
that service needs the scheduler keys, and waiting jobs start only while it runs.
Tack ends and starts again only a service it started itself, after three looks
without an answer (more while a job is being submitted through it).

A longer script goes inside a spec, on stdin: `--spec @- <<'EOF' … EOF`. There is
no script file and no job directory to make. A cluster can be a machine that molq
opens for the first job and closes when it has been idle (`lifecycle` in its
definition); jobs are submitted to it like to any other. Agents read the exact commands,
and what the machine's owner set in molq, from the `compute_guide` tool; autodev's workers have
them in their instructions. These jobs are molq's: see them with `molq job list
<cluster> --project-root <project>/.tack`.

**Output** is read with `molq job logs --ref '<ref>'`; molq keeps it 3 days in
its own database. Files a job writes in its own directory are in
`<project>/.tack/.molq/jobs/<run>/` (git ignores `.tack/`; the project must lie
under the cluster's shared roots) and are removed after seven days without
a change.

**The ledger** (DSH storage domain `compute`, one file,
`$TACK_HOME/storages/compute.json`) has the jobs Tack's own plugins submit
through molq (taskforge, autodev's independent checks): every unfinished one and
the last 2,000 finished ones, each carried in its session as a background job.
The Compute tab, `compute_status`, `compute_cancel`, `compute_logs` and `tack
compute list | status | cancel | delete | logs` read it. After a restart
unfinished jobs are polled again, and one that was on its way to molq is handed
over again with the same request key, which molq submits at most once. Jobs are
followed, and `molq serve` is kept up, in `tack web` only.

When molq does not say whether it took a submission (a timeout, a broken
connection), the job stays `submitting` and is handed over again under the same
key, at the polling pace and then less often, until molq has an answer. It is
`failed` only when molq refused it or was never reached, and `lost` when nobody
could confirm it within a day. A job molq no longer has (another registry, a
removed cluster, no record of it for an hour) is `lost` too; a scheduler that is
out of reach for a while changes nothing.
