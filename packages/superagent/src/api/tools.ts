/**
 * Tools for the host's own agent (the DSH main session): read the board,
 * steer it, and hand it work. Plain tool objects, no runtime imports.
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

export function superagentTools(engine: Engine): ToolLike[] {
  return [
    {
      name: "superagent_status",
      description: "Show the Superagent board: paused or not, health, and each task (repo#number, stage, waiting on, attempts, last summary or error). Pass task to see one task in full, with its attempt history.",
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
          tasks: snapshot.tasks.slice(0, 50).map((t) => ({ task: t.key, title: t.title, stage: t.stage, waitingOn: t.waitingOn, driver: t.driver, attempts: t.attempts, pr: t.prNumber, summary: t.summary, error: t.lastError })),
        };
      },
    },
    {
      name: "superagent_control",
      description: "Steer the Superagent: pause (no dispatch, no GitHub writes) or resume it, retry a blocked or waiting task now, or cancel a task (stops its worker and removes its workspace).",
      parameters: obj({ action: { type: "string", enum: ["pause", "resume", "retry", "cancel"] }, task: { type: "string", description: "owner/repo#number, for retry and cancel" } }, ["action"]),
      output,
      async execute(args) {
        return control(engine, (args ?? {}) as Record<string, unknown>);
      },
    },
    {
      name: "superagent_enqueue",
      description: "Give the Superagent a task on a GitHub issue or pull request of a configured repository, as if the owner had mentioned the bot there. It works in its own checkout, then pushes, opens a pull request and comments on the issue.",
      parameters: obj(
        {
          repo: { type: "string", description: "owner/name" },
          number: { type: "integer", description: "issue or pull request number" },
          instruction: { type: "string", description: "what to do" },
          driver: { type: "string", enum: ["codex", "claude"], description: "worker; defaults to the repository's WORKFLOW.md or the plugin default" },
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
