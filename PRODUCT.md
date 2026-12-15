# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The developer who owns a code base and lets Tack develop it. They start an
autodev run against a reference implementation (an oracle such as PySCF),
leave it running unattended for hours across several waves, and come back to
see where it is, what landed, what is stuck and why. When something looks
wrong they drill into a single agent call; later they compare runs and the
ledger across days. They read Tack's browser UI on a wide desktop screen, in
the main panel.

## Product Purpose

Tack is an agent harness over DeepSeek Harness (DSH). Its browser UI is DSH's
web shell with Tack's plugins mounted into its slots. The Autodev plugin runs
an autonomous development loop: per wave it takes a census of gaps against
the oracle, then for each item runs Research, Implement, Port (one per
backend), Verify, Optimize rounds and Simplify, gates the item on accuracy
and on speed against the oracle per backend, and delivers it (a merge or a
PR), then cleans up and updates the ledger. Success is that the person can
trust an unattended run: they see its state, its decisions and their
reasons without reading raw logs.

## Positioning

The run is the record. Everything the panel shows is read from what the run
wrote: the engine's phase, agent and log events, the journal `@tack/lab`
writes in molab's workspace format, and the run's return value (landed,
blocked, unfinished, the ledger). The panel invents no state of its own.

## Operating Context

- The panel lives in DSH's browser shell: the Autodev entry in the sidebar
  (main panel, wide) and an Autodev tab in a session's right sidebar.
- Every run belongs to a session; it can be started from the panel, from a
  conversation (`autodev_run`) or from a terminal (`tack autodev run`).
- Compute runs on the one registered cluster (Lavas) through molq; a backend
  is `remote`, `local` or `build-only`.
- The board keeps up to 50 runs across restarts
  (`$TACK_HOME/autodev/board.json`).

## Capabilities and Constraints

- Every Tack plugin panel and tab is drawn over the same two graphs of the
  lab records: **Knowledge** (documents and their links, the big picture)
  and **Workflow** (one execution's tasks as a left-to-right FlowGram). The
  autodev redesign stays on that basis and fits it to autodev's tasks
  (confirmed 2026-12-13).
- The client is a single browser module loaded through DSH's module table:
  React from DSH, no bundler for the client itself; the full FlowGram and
  knowledge viewers come from a molab web checkout bundled at build time and
  run in an iframe, with a fallback when no checkout is present.
- Data available to the client: run status, declared phases, current phase,
  agent calls (seq, label encoding item and step, phase, outcome, start and
  end), narration lines (phase and log), the journal's task configs, the
  error, and the return value.
- Agent labels encode the item and step: `census-w<n>`, `research-<slug>`,
  `impl-<slug>`, `port-<slug>-<backend>`, `verify-<slug>`,
  `optimize-<slug>-<round>`, `revert-<slug>-<round>`, `simplify-<slug>`,
  `deliver-w<n>`, `cleanup-w<n>`, `ledger-w<n>`.
- Runs are started with JSON `args` (target, goal, oracle, gap sources,
  backends, build/test commands, compute, gates such as
  `min_oracle_speedup`) and a worker provider.

## Product Principles

1. Read the run, never a copy of it: every state shown comes from the run's
   own events, journal or result.
2. Unattended first: the first thing on screen answers "where is it, what
   landed, what is stuck and why".
3. Knowledge for why, FlowGram for how: the two lab graphs stay the two ways
   in, shaped by autodev's waves, items and gates.
4. Every decision has its reason next to it: a gate's verdict carries its
   numbers.
