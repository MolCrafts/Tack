/**
 * `tack check`: does each agent this profile would run actually answer?
 *
 * Three backends, each checked the way it runs:
 *   main / <provider>/<model>   the DSH agent loop's model, one request through the profile's LLM router
 *   codex[/<model>]             the `codex` subagent: the package-local Codex over app-server, with the
 *                               login's offered models (`model/list`), then one read-only turn
 *   claude-code[/<model>]       the `claude-code` subagent: the Claude Agent SDK's pinned Claude Code
 *                               with native settings, credential variables stripped as DSH does
 * With no target, the profile's own roles: its default model and every mounted subagent provider
 * with the model its row fixes. Tack-shaped: no runtime imports.
 */
import type { ModelSelection, Runtime, SubagentRow } from "./runtime/dsh.js";

export const CHECK_PROMPT = "Reply with exactly: OK";

export type CheckTarget =
  | { kind: "main"; label: string; selection?: ModelSelection }
  | { kind: "codex"; label: string; model?: string; effort?: string; env?: Record<string, string> }
  | { kind: "claude-code"; label: string; model?: string; env?: Record<string, string> };

export interface CheckResult {
  target: CheckTarget;
  /** What was tried: the model, or the backend's default. */
  model: string;
  ok: boolean;
  answer?: string;
  error?: string;
  /** Extra lines: offered models, versions. */
  notes: string[];
  ms: number;
}

/** `main`, `codex`, `codex/<model>`, `claude-code/<model>` (or `claude/<model>`), `<provider>/<model>`. */
export function parseTarget(text: string): CheckTarget {
  const value = text.trim();
  if (value === "main") return { kind: "main", label: "main" };
  const slash = value.indexOf("/");
  const head = slash === -1 ? value : value.slice(0, slash);
  const model = slash === -1 ? undefined : value.slice(slash + 1).trim() || undefined;
  if (head === "codex") return { kind: "codex", label: "codex", ...(model !== undefined && { model }) };
  if (head === "claude-code" || head === "claude") return { kind: "claude-code", label: "claude-code", ...(model !== undefined && { model }) };
  if (slash === -1 || model === undefined) throw new Error(`tack check: "${value}" is not main, codex[/<model>], claude-code[/<model>] or <provider>/<model>`);
  return { kind: "main", label: value, selection: { provider: head, model } };
}

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);
const stringMap = (value: unknown): Record<string, string> | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

/** The profile's roles: the default model, then each mounted subagent provider as its row configures it. */
export function profileTargets(rows: readonly SubagentRow[]): CheckTarget[] {
  const targets: CheckTarget[] = [{ kind: "main", label: "main" }];
  for (const row of rows) {
    const model = text(row.config.model);
    const env = stringMap(row.config.env);
    if (row.kind === "codex") {
      const effort = text(row.config.effort);
      targets.push({ kind: "codex", label: `subagent ${text(row.config.providerName) ?? "codex"}`, ...(model !== undefined && { model }), ...(effort !== undefined && { effort }), ...(env !== undefined && { env }) });
    }
    if (row.kind === "claude-code") targets.push({ kind: "claude-code", label: `subagent ${text(row.config.providerName) ?? "claude-code"}`, ...(model !== undefined && { model }), ...(env !== undefined && { env }) });
    // `spawn` runs on the parent's model: the main check covers it.
  }
  return targets;
}

export interface Probes {
  main(selection: ModelSelection | undefined): Promise<{ model: string; ok: boolean; answer?: string; error?: string }>;
  codex(target: Extract<CheckTarget, { kind: "codex" }>): Promise<{ version: string; offered: { id: string; isDefault: boolean }[]; model?: string; ok: boolean; answer?: string; error?: string }>;
  claude(target: Extract<CheckTarget, { kind: "claude-code" }>): Promise<{ version?: string; model?: string; ok: boolean; answer?: string; error?: string }>;
}

export async function runCheck(target: CheckTarget, probes: Probes): Promise<CheckResult> {
  const started = Date.now();
  const done = (result: Omit<CheckResult, "target" | "ms">): CheckResult => ({ target, ...result, ms: Date.now() - started });
  try {
    if (target.kind === "main") {
      const probe = await probes.main(target.selection);
      return done({ model: probe.model, ok: probe.ok, ...(probe.answer !== undefined && { answer: probe.answer }), ...(probe.error !== undefined && { error: probe.error }), notes: [] });
    }
    if (target.kind === "codex") {
      const probe = await probes.codex(target);
      const offered = probe.offered.map((model) => `${model.id}${model.isDefault ? " (default)" : ""}`);
      const notes = [`Codex ${probe.version}; this login is offered: ${offered.join(", ") || "(could not list)"}`];
      let error = probe.error;
      if (!probe.ok && target.model !== undefined && probe.offered.length > 0 && !probe.offered.some((model) => model.id === target.model)) {
        error = `${target.model} is not offered to this Codex login${error ? ` — ${error}` : ""}`;
      }
      return done({ model: probe.model ?? target.model ?? "(login default)", ok: probe.ok, ...(probe.answer !== undefined && { answer: probe.answer }), ...(error !== undefined && { error }), notes });
    }
    const probe = await probes.claude(target);
    return done({
      model: probe.model ?? target.model ?? "(settings default)",
      ok: probe.ok,
      ...(probe.answer !== undefined && { answer: probe.answer }),
      ...(probe.error !== undefined && { error: probe.error }),
      notes: probe.version !== undefined ? [`Claude Code ${probe.version} (the SDK's pinned build)`] : [],
    });
  } catch (error) {
    return done({ model: "", ok: false, error: error instanceof Error ? error.message : String(error), notes: [] });
  }
}

/** The real probes: the profile's LLM router, @tack/codex, @tack/harness. */
export function liveProbes(runtime: Runtime, profile: string, timeoutMs: number): Probes {
  return {
    main: async (selection) => {
      const chosen = selection ?? (await runtime.currentModel(profile));
      const probe = await runtime.probeModel(profile, chosen, CHECK_PROMPT, timeoutMs);
      return { model: `${chosen.provider}/${chosen.model}`, ...probe };
    },
    codex: async (target) => {
      const { checkCodex } = await import("@tack/codex/check");
      return checkCodex({ timeoutMs, ...(target.model !== undefined && { model: target.model }), ...(target.effort !== undefined && { effort: target.effort as never }), ...(target.env !== undefined && { env: target.env }) });
    },
    claude: async (target) => {
      const { checkClaudeCode } = await import("@tack/harness");
      return checkClaudeCode({ timeoutMs, ...(target.model !== undefined && { model: target.model }), ...(target.env !== undefined && { env: target.env }) });
    },
  };
}

export function formatCheck(result: CheckResult): string {
  const seconds = `${(result.ms / 1000).toFixed(1)}s`;
  const head = `${result.ok ? "ok  " : "FAIL"}  ${result.target.label.padEnd(20)} ${result.model}  ${seconds}`;
  const lines = [head];
  if (result.ok && result.answer !== undefined) lines.push(`      answered: ${JSON.stringify(result.answer.slice(0, 80))}`);
  if (result.error !== undefined) lines.push(`      ${result.error.split("\n").join("\n      ")}`);
  for (const note of result.notes) lines.push(`      ${note}`);
  return lines.join("\n") + "\n";
}
