// A minimal `codex app-server` stand-in: newline-delimited JSON-RPC on stdio.
// Records every client message to $FAKE_LOG; each turn writes turn-<n>.txt in
// cwd and answers with a final message. Input text "hang" never completes; "die" exits mid-turn.
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (m) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, `${JSON.stringify(m)}\n`);
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
let turns = 0;
let thread = "thread-new";

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.id === undefined) return; // notification or response to our request
  if (m.method === undefined) return;
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { userAgent: "fake" } });
    case "thread/start":
      return send({ id: m.id, result: { thread: { id: thread, ephemeral: false }, model: "fake" } });
    case "thread/resume":
      if (m.params.threadId === "gone") return send({ id: m.id, error: { code: -32600, message: "no such thread" } });
      thread = m.params.threadId;
      return send({ id: m.id, result: { thread: { id: thread } } });
    case "turn/interrupt": {
      send({ id: m.id, result: {} });
      return send({ method: "turn/completed", params: { threadId: thread, turn: { id: `turn-${turns}`, status: "interrupted" } } });
    }
    case "turn/start": {
      turns += 1;
      const turnId = `turn-${turns}`;
      const text = m.params.input[0].text;
      // A notification before the response: the client must hold it until it knows the turn id.
      send({ method: "item/started", params: { threadId: thread, turnId, item: { type: "agentMessage" } } });
      send({ id: m.id, result: { turn: { id: turnId, status: "inProgress" } } });
      // Ask for an approval the client must decline.
      send({ id: 900 + turns, method: "item/commandExecution/requestApproval", params: { threadId: thread, turnId, command: "rm -rf /" } });
      if (text === "hang") return;
      if (text === "die") process.exit(7);
      writeFileSync(`turn-${turns}.txt`, text);
      send({ method: "item/completed", params: { threadId: thread, turnId, item: { type: "commandExecution", command: "ls", cwd: ".", status: "completed", exitCode: 0 } } });
      send({ method: "item/completed", params: { threadId: thread, turnId, item: { type: "agentMessage", phase: "final_answer", text: `done: ${text}` } } });
      send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId, tokenUsage: { total: { inputTokens: 10, outputTokens: 5 } } } });
      return send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status: "completed" } } });
    }
    default:
      return send({ id: m.id, error: { code: -32601, message: "unknown" } });
  }
});
