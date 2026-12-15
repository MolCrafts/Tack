---
name: tack-runtime-update
description: Moves Tack's pinned DeepSeek Harness runtime to a new exact version and re-reviews the runtime closure. Use when updating the @deepseek-ai/* pin or when a dependency change makes runtime-closure diff report unreviewed, stale or forbidden packages.
---

# tack-runtime-update

Every `@deepseek-ai/*` package is pinned by hand to one exact version and
every installed runtime package is classified in
`packages/tack/runtime-closure.json`. AGENTS.md `## Runtime updates` owns
the procedure and the current pin; `## Design preferences` owns the rules.
Node >= 22.18 runs the TypeScript scripts directly.

## Steps

1. **Choose the version.** Use the version of `@deepseek-ai/dsh` on the npm
   `latest` tag; the `latest` tag of individual packages is stale and the
   `alpha` tag is not the pin.
2. **Set every pin.** Change every `@deepseek-ai/*` entry in
   `packages/*/package.json` to the same exact version, with no ranges.
3. **Install.** `npm install`.
4. **Review the closure.** `node scripts/runtime-closure.ts diff`, decide
   use, compose, disable or forbidden for each new package, then
   `node scripts/runtime-closure.ts write` and read its output before
   committing.
5. **Run the gates.**

   ```bash
   npm run lint && npm run typecheck && npm test
   ```

   A changed Remote surface shows up in `@tack/attach`'s regenerated Typert
   contracts; review that diff.
6. **Record the new pin.** Update the version named in AGENTS.md and
   `docs/guide/runtime-updates.md`.

## Done when

- Every `@deepseek-ai/*` pin is the same exact version
  (`tests/unit/runtime-pins.test.ts` passes).
- `node scripts/runtime-closure.ts diff` exits 0.
- `npm run lint`, `npm run typecheck` and `npm test` pass.
