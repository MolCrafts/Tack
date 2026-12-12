---
name: tack-test
description: Writes or changes Tack unit tests under rstest. Use when adding or changing behavior in a Tack package, bundle or script, or when a test fails.
---

# tack-test

Tests run under rstest (`rstest.config.ts`, parallel, 30 s per test) and
need no API key. AGENTS.md `## Testing` owns the rules; `## Build and gates`
owns the commands.

## Steps

1. **Write a unit test.** Every test goes in `tests/unit/`. Test the
   function or module directly; do not boot `tack web`, drive a model or
   install from source. There are no end-to-end suites.
2. **Use the fakes.** molab through `tests/fake-molab.ts`, the superagent
   host through `tests/superagent-fakes.ts`.
3. **Keep the guard tests green.** `isolation`, `closure` and
   `architecture` in `tests/unit/` enforce AGENTS.md `## Design
   preferences`; change the code, not the guard.
4. **Run.** `npm test` (build, then every test); one file with
   `npx rstest run tests/unit/<name>.test.ts`.

## Done when

- The changed behavior has a unit test.
- `npm test` passes, guard tests included.
