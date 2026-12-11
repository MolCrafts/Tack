---
name: tack-verify
description: Runs the Tack build, lint, typecheck, test and install gates that CI runs and fixes each failure at its cause. Use when a change is ready to push, before opening a pull request to dev, or when CI reports a failure.
---

# tack-verify

AGENTS.md `## Build and gates` owns the commands and the CI description
(`.github/workflows/test.yml`); `## Design preferences` owns the rules the
guard tests and `lint:c1` enforce.

## Steps

1. **Install from the lockfile.** `npm ci` (or `npm run setup`, which also
   builds, links `tack` and runs `tack doctor`).
2. **Register a new package.** A new package's `src` must be in the root
   `tsconfig.json` `include` and in the root `build` script of
   `package.json`.
3. **Build.** `npm run build`.
4. **Lint.** `npm run lint` runs `rslint --type-check` and then `lint:c1`
   (no `molab` in `packages/paper-core` or `packages/taskforge`).
5. **Type-check.** `npm run typecheck`.
6. **Test.** `npm test`, then `npm run test:install`.
7. **Check the runtime closure.** `node scripts/runtime-closure.ts diff`
   reports nothing unreviewed, stale or forbidden; a dependency change
   follows the `tack-runtime-update` skill.
8. **Fix causes, not gates.** Do not relax `rslint.config.ts`, weaken a
   guard test or add a `molab` exception to get green.

## Done when

- `npm run build`, `npm run lint`, `npm run typecheck` and `npm test` pass.
- `npm run test:install` passes.
- `node scripts/runtime-closure.ts diff` exits 0.
