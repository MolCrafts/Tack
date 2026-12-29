// A stand-in for `claude -p --output-format stream-json`: logs argv, cwd, env
// and stdin to $FAKE_LOG, then streams one turn. Stdin "fail" fails the turn;
// `--resume gone` reports a missing conversation.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ args, cwd: process.cwd(), env: process.env, stdin })}\n`);
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const session = flag("--resume") ?? flag("--session-id");
if (flag("--resume") === "gone") {
  out({ type: "result", subtype: "error_during_execution", is_error: true, result: "No conversation found with session ID: gone" });
  process.exit(1);
}
out({ type: "system", subtype: "init", session_id: session });
out({ type: "assistant", session_id: session, message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }, { type: "text", text: "all good" }] } });
if (stdin === "fail") out({ type: "result", subtype: "error_during_execution", is_error: true, result: "model overloaded", session_id: session });
else out({ type: "result", subtype: "success", is_error: false, result: `ok: ${stdin}`, session_id: session, usage: { input_tokens: 3, output_tokens: 2 } });
