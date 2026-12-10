---
name: tack-docs
description: Updates Tack's user documentation in README.md, the design specs in docs/specs/ and script header comments. Use when a change alters install, usage, plugins, subagents, workflows, research tools, attach, runtime updates or environment variables.
---

# tack-docs

AGENTS.md `## Documentation` owns the rules: user documentation is
`README.md`, design specs live in `docs/specs/`, and every script carries a
header comment stating what it does and how to run it. No further
documentation rules exist, and there is no site build.

## Steps

1. **Find the README section.** `README.md` has one section per topic:
   Install, First test, Usage, Plugins, Subagents, Workflows, Research
   (Molab), Attach, Runtime updates, Environment.
2. **Edit it to match the code.** Commands and environment variables must
   be ones the code accepts; keep `## Runtime updates` in step with
   AGENTS.md `## Runtime updates`.
3. **Update the spec when the design changes.** `docs/specs/paper-plugins.md`
   (in Chinese) is the paper-plugin design; keep its constraints (C1-C7)
   consistent with the code.
4. **Keep script headers current.** A changed or new file in `scripts/`
   gets a header comment with its purpose and run command, like
   `scripts/runtime-closure.ts`.
5. **Check the commands you wrote.** Run each new or changed command once,
   or confirm it in `package.json`.

## Done when

- The README section for the changed topic describes current behavior.
- Specs and script headers match the code.
- Every documented command exists.
