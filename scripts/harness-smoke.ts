/**
 * M1 acceptance (docs/specs/question-plugins.md §12): the same DSH tool plugin
 * (`examples/plugin-echo`) runs on every harness. For each harness it:
 *   1. starts a session through the Tack host with the plugin loaded;
 *   2. asks the agent to call `tack_echo` with a random token — the tool must
 *      run (bridge events) and the answer must carry the token;
 *   3. sends a second turn in the same session (state kept across turns);
 *   4. closes it and exports the record to ATIF with Harbor's own converter and
 *      validator, which must pass.
 *
 *   HARBOR_PYTHON=/path/to/python-with-harbor node scripts/harness-smoke.ts [codex|claude-code ...]
 *
 * Uses the CLIs' own logins (`codex`, `claude` on PATH) and real models, so it
 * asserts outcomes, never wording. Records go to a throwaway directory printed
 * at the end.
 */
import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Host, exportAtif, type HarnessEvent, type PluginModule } from "@tack/harness";

const echo = (await import(join(import.meta.dirname, "..", "examples", "plugin-echo", "index.js"))) as PluginModule;

const PYTHON = process.env.HARBOR_PYTHON ?? join(homedir(), ".tack", "harbor-venv", "bin", "python");
const harnesses = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["codex", "claude-code"];
const root = mkdtempSync(join(tmpdir(), "tack-harness-smoke-"));
let failed = false;

function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed = true;
}

for (const id of harnesses) {
  console.log(`\n== ${id}`);
  const host = new Host();
  await host.plugin(echo);
  await host.plugin((ctx: { instructions: { add(text: string): void } }) => {
    ctx.instructions.add("When asked to echo something, call the tack_echo tool and report exactly what it returned.");
  }, undefined);
  const cwd = mkdtempSync(join(root, `${id}-cwd-`));
  const record = join(root, `${id}-record`);
  const events: HarnessEvent[] = [];
  const session = await host.start({ harness: id, cwd, record, permissions: "full" });
  session.on((event) => events.push(event));
  const token = randomBytes(4).toString("hex");
  const first = await session.send(`Echo the token ${token} with the tack_echo tool, then reply with the tool's result only.`);
  check(first.status === "completed", `turn 1 completed (${first.status}${first.error ? `: ${first.error}` : ""})`);
  check(events.some((event) => event.type === "tool.after" && event.tool === "tack_echo" && event.source === "plugin" && event.ok), "plugin tool tack_echo ran through the bridge");
  check((first.answer ?? "").includes(token), `answer carries the token (${JSON.stringify(first.answer?.slice(0, 80))})`);
  const second = await session.send("What token did you echo in the previous turn? Reply with the token only.");
  check(second.status === "completed" && (second.answer ?? "").includes(token), `turn 2 remembers the token (${JSON.stringify(second.answer?.slice(0, 80))})`);
  check(events.filter((event) => event.type === "turn.end").length === 2, "two turn.end events");
  await session.close();
  const atif = await exportAtif(PYTHON, id, record, join(root, `${id}.atif.json`));
  check(atif.valid, `ATIF valid by Harbor's validator (${atif.steps} steps${atif.errors.length > 0 ? `; ${atif.errors.slice(0, 3).join("; ")}` : ""})`);
  console.log(`session ${session.id}; record ${record}`);
}

console.log(`\nrecords: ${root}`);
process.exit(failed ? 1 : 0);
