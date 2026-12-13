/**
 * @tack/ui: Tack's brand in DSH's browser shell, and the `tackTasks` session
 * projection (./tasks.ts) that tells the browser which Tack plugin tasks a
 * session owns, so opening the session opens their right-sidebar tabs.
 */
import { definition } from "./tasks.js";

export { applyEvent, definition, KEY, TACK_TASK_KINDS, view, type TackTask, type TackTasksView } from "./tasks.js";

interface Context {
  inject(names: ["sessionProjections"], callback: (ctx: { sessionProjections: { register(definition: unknown): () => void }; effect(execute: () => () => void, label?: string): void }) => void): unknown;
}

export function apply(ctx: Context): void {
  ctx.inject(["sessionProjections"], (c) => {
    c.effect(() => c.sessionProjections.register(definition), "tack-ui: tackTasks projection");
  });
}
