/**
 * Tools for the host's own agent (the DSH main session): read the board,
 * steer it, and ask it something. There while the bot is on. Plain tool objects, no runtime imports.
 */
import type { Engine } from "../core/engine.js";
import { control } from "./http.js";

export interface ToolLike {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render(args: unknown, value: unknown): { type: "text"; text: string }[] };
  execute(args: unknown): Promise<unknown>;
}

/** Results are JSON objects; the model reads them as formatted JSON. */
const output: ToolLike["output"] = {
  schema: { type: "object" },
  render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
};

const obj = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({ type: "object", properties, required, additionalProperties: false });

export function reinTools(engine: Engine): ToolLike[] {
  return [
    {
      name: "rein_status",
      description: "Show the board of Rein's GitHub bot: paused or not, health, and each task (repo#number, stage, attempts, last summary or error). Pass task to see one task in full, with its attempt history.",
      parameters: obj({ task: { type: "string", description: "owner/repo#number" } }),
      output,
      async execute(args) {
        const key = (args as { task?: unknown } | null)?.task;
        const snapshot = engine.snapshot();
        if (typeof key === "string") return snapshot.tasks.find((t) => t.key === key) ?? { error: `no task ${key}` };
        return {
          paused: snapshot.paused,
          running: `${snapshot.running}/${snapshot.maxWorkers}`,
          health: snapshot.health,
          pendingEffects: snapshot.effects.pending,
          tasks: snapshot.tasks.slice(0, 50).map((t) => ({ task: t.key, title: t.title, stage: t.stage, mode: t.mode, attempts: t.attempts, summary: t.summary, error: t.lastError })),
        };
      },
    },
    {
      name: "rein_control",
      description: "Steer Rein's GitHub bot: pause (nothing read, no GitHub writes) or resume it, retry a blocked or finished task now, or cancel a task (stops its reader and removes its checkout).",
      parameters: obj({ action: { type: "string", enum: ["pause", "resume", "retry", "cancel"] }, task: { type: "string", description: "owner/repo#number, for retry and cancel" } }, ["action"]),
      output,
      async execute(args) {
        return control(engine, (args ?? {}) as Record<string, unknown>);
      },
    },
    {
      name: "rein_enqueue",
      description: "Have Rein's GitHub bot review a pull request or answer on an issue or pull request of a repository it serves, as if the owner had mentioned it there. What it finds is posted on GitHub. For code on this machine, delegate to the specialist rein instead.",
      parameters: obj(
        {
          repo: { type: "string", description: "owner/name" },
          number: { type: "integer", description: "issue or pull request number" },
          instruction: { type: "string", description: "the question, or what to review" },
        },
        ["repo", "number", "instruction"],
      ),
      output,
      async execute(args) {
        return control(engine, { ...(args as Record<string, unknown>), action: "enqueue" });
      },
    },
  ];
}
