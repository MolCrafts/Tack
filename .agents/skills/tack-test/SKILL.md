---
name: tack-test
description: Writes or changes Tack unit, integration and install tests under rstest and runs them against the scripted fake model and fake molab. Use when adding or changing behavior in a Tack package, bundle or script, or when a test fails.
---

# tack-test

Tests run under rstest (`rstest.config.ts`, serial, 120 s per test) and need
no API key. AGENTS.md `## Testing` owns the rules; `## Build and gates`
owns the commands.

## Steps

1. **Pick the suite.** Pure logic goes in `tests/unit/`; behavior that boots
   the runtime goes in `tests/integration/`; clean-install behavior goes in
   `tests/install/` (`rstest.install.config.ts`).
2. **Use the fakes.** Drive the model with `tests/fake-model.ts` and molab
   with `tests/fake-molab.ts` (the taskforge host with
   `tests/taskforge-fakes.ts`); assert outcomes, never model wording.
3. **Keep the guard tests green.** `isolation`, `closure` and
   `architecture` in `tests/unit/` enforce AGENTS.md `## Design
   preferences`; change the code, not the guard.
4. **Iterate fast.** `npm run test:unit` runs `tests/unit` without a build;
   one file runs in the same `rstest run <path>` form after `npm run build`,
   e.g. `npx rstest run tests/integration/plugin.test.ts`.
5. **Run the full suites.**

   ```bash
   npm test                 # build, then unit and integration
   npm run test:agent       # tack run end to end
   npm run test:install     # clean install from source; a few minutes
   ```

6. **Run the live smoke only with keys.** `DEEPSEEK_API_KEY=... npm run
   test:live`; each check skips without its keys.

## Done when

- The changed behavior has a unit or integration test.
- `npm test` passes, guard tests included.
- `npm run test:install` passes when packaging, `bin` or install paths
  changed.
