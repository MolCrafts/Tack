/**
 * `@molcrafts/dsh-taskforge`: the DSH host adapter for TaskFoundry (spec §6).
 * Tools run TaskFoundry's stage CLIs, wisehub and the Lavas blind service
 * (`taskfoundry-lavas`); the persona and skill point the agent at
 * TaskFoundry's own contracts and skills. Public DSH extension points only.
 */
import { BlindAlarms } from "./alarm.js";
import { parseConfig } from "./config.js";
import { dshWaker } from "./dsh/waker.js";
import { toDshTool } from "./dsh/adapter.js";
import { Jobs } from "./jobs.js";
import { persona, SKILL_DESCRIPTION, SKILL_NAME, SKILL_WHEN, skillBody } from "./persona.js";
import { paperClaimsTool, paperIngestTool } from "./tools/paper-tools.js";
import { tfBlind, tfBlindStatus, tfEnv, tfResearch, tfStage } from "./tools/tf-tools.js";
import type { TaskforgeDeps, ToolSpec } from "./tools/types.js";

export const name = "taskforge";
export const inject = ["tools"];

export { parseConfig, type TaskforgeConfig } from "./config.js";
export { persona, skillBody } from "./persona.js";

export function taskforgeTools(deps: TaskforgeDeps): ToolSpec<never>[] {
  return [
    ...(deps.config.paperTools ? [paperIngestTool(), paperClaimsTool()] : []),
    tfStage(deps),
    tfResearch(deps),
    tfEnv(deps),
    tfBlind(deps),
    tfBlindStatus(deps),
  ] as ToolSpec<never>[];
}

interface TaskforgeContext {
  tools: { register(definition: unknown): () => void };
  get(name: string): unknown;
  effect?(execute: () => () => void, label?: string): void;
  inject(deps: string[], callback: (ctx: TaskforgeContext) => void): unknown;
  skills?: { register(skill: { name: string; description: string; whenToUse?: string; content: string; source: string }): () => void };
  systemPrompt?: { section(section: { name: string; order: number; text: string; interpolate?: boolean }): () => void };
}

export function apply(ctx: TaskforgeContext, rawConfig: unknown): void {
  const config = parseConfig(rawConfig);
  const alarms = new BlindAlarms(config);
  const deps: TaskforgeDeps = { config, jobs: new Jobs(), alarms };
  for (const spec of taskforgeTools(deps)) ctx.tools.register(toDshTool(spec));
  // TaskFoundry blind-completion notifications: wake the session that started the attempt.
  // Without a session controller (headless runs) they stay queued and tf_blind_status shows them.
  const wake = dshWaker((service) => ctx.get(service));
  ctx.effect?.(() => {
    let busy = false;
    const timer = setInterval(() => {
      if (busy || wake === undefined) return;
      busy = true;
      void alarms.deliver(wake).finally(() => (busy = false));
    }, config.notifySeconds * 1000);
    timer.unref();
    return () => clearInterval(timer);
  }, "taskforge: blind completion notifications");
  ctx.inject(["skills"], (skillsCtx) => {
    skillsCtx.skills?.register({ name: SKILL_NAME, description: SKILL_DESCRIPTION, whenToUse: SKILL_WHEN, content: skillBody(config.taskfoundry.root), source: "bundled" });
  });
  ctx.inject(["systemPrompt"], (promptCtx) => {
    promptCtx.systemPrompt?.section({ name: "taskforge:persona", order: 9_500, text: persona(config.taskfoundry.root), interpolate: false });
  });
}
