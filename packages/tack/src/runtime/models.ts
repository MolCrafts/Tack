/**
 * Model, provider, and credential operations over a booted profile's own
 * services (agent default model, LLM router, settings, credentials). Every
 * write goes through the runtime's validated services, never raw YAML.
 * Runtime-facing; only the runtime module imports this file.
 */

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

export interface ProviderModels {
  provider: string;
  name: string;
  models: { id: string; name: string }[];
}

/** A provider route Tack can configure through the multi-provider adapter. */
export interface ProviderRoute {
  apiKeyEnv?: string;
  displayName?: string;
  api?: "openai-completions" | "openai-responses" | "anthropic-messages";
  baseURL?: string;
  models?: { id: string }[];
}

/** The adapter row whose `providers` map holds Tack-configured routes. */
export const MULTI_PROVIDER_NS = "llm-pi-ai";

interface Services {
  agentDefaultModel?: { currentSelection(): ModelSelection; saveSelection(next: ModelSelection): Promise<void> };
  llm?: {
    listProviders(): { id: string; name: string }[];
    listModels(provider: string): Promise<{ provider: string; id: string; name: string }[]>;
    /** Throws an error whose `code` is `UNKNOWN_MODEL` when the route refuses the id. */
    resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<unknown>;
  };
  settings?: {
    mutate(ns: string, ops: readonly ({ op: "set"; path: readonly string[]; value: unknown } | { op: "unset"; path: readonly string[] })[]): Promise<void>;
    describe(): { ns: string; value: unknown }[];
  };
}

export type ServiceGetter = { get(service: string): unknown };

function service<K extends keyof Services>(ctx: ServiceGetter, name: K): NonNullable<Services[K]> {
  const found = ctx.get(name) as Services[K] | undefined;
  if (found === undefined) throw new Error(`tack: the runtime service "${name}" is not available in this profile`);
  return found as NonNullable<Services[K]>;
}

export function currentSelection(ctx: ServiceGetter): ModelSelection {
  const { provider, model, reasoningEffort } = service(ctx, "agentDefaultModel").currentSelection();
  return { provider, model, ...(reasoningEffort !== undefined && { reasoningEffort }) };
}

export async function listProviderModels(ctx: ServiceGetter, only?: string): Promise<ProviderModels[]> {
  const llm = service(ctx, "llm");
  const providers = llm.listProviders().filter((provider) => only === undefined || provider.id === only);
  if (only !== undefined && providers.length === 0) throw new Error(`tack: provider "${only}" is not configured`);
  const result: ProviderModels[] = [];
  for (const provider of providers) {
    const models = await llm.listModels(provider.id).catch(() => []);
    result.push({ provider: provider.id, name: provider.name, models: models.map(({ id, name }) => ({ id, name })) });
  }
  return result;
}

/**
 * Save the default model. The provider must be routable in this profile. A
 * model the provider does not list is saved only when the route would still
 * send it (the DeepSeek route sends any id; a catalog or custom route refuses
 * one it does not declare), and is reported through the returned flag.
 */
export async function saveSelection(ctx: ServiceGetter, next: ModelSelection): Promise<{ listed: boolean }> {
  const llm = service(ctx, "llm");
  if (!llm.listProviders().some((provider) => provider.id === next.provider)) {
    throw new Error(`tack: provider "${next.provider}" is not configured; add it with \`tack provider add ${next.provider}\``);
  }
  const models = await llm.listModels(next.provider).catch(() => []);
  const listed = models.some((model) => model.id === next.model);
  if (!listed) await refuseUnknownModel(llm, next);
  await service(ctx, "agentDefaultModel").saveSelection(next);
  return { listed };
}

/** Longest `model use` waits for a route to say whether it knows a model. */
const RESOLVE_TIMEOUT_MS = 15_000;

/** Refuse a model the route itself rejects; any other resolution failure (offline, no key yet) is not a verdict. */
async function refuseUnknownModel(llm: NonNullable<Services["llm"]>, next: ModelSelection): Promise<void> {
  const refusal = await llm.resolveModelInfo(next.provider, next.model, AbortSignal.timeout(RESOLVE_TIMEOUT_MS)).then(
    () => undefined,
    (error: unknown) => (error instanceof Error && (error as { code?: unknown }).code === "UNKNOWN_MODEL" ? error : undefined),
  );
  if (refusal !== undefined) {
    throw new Error(`tack: ${next.provider} has no model "${next.model}" (${refusal.message}); see \`tack model list --provider ${next.provider}\``);
  }
}

/** Routes configured through the multi-provider adapter in this profile. */
export function configuredRoutes(ctx: ServiceGetter): Record<string, ProviderRoute> {
  const section = service(ctx, "settings")
    .describe()
    .find((entry) => entry.ns === MULTI_PROVIDER_NS);
  const providers = (section?.value as { providers?: Record<string, ProviderRoute> } | undefined)?.providers;
  return { ...(providers ?? {}) };
}

export async function setRoute(ctx: ServiceGetter, id: string, route: ProviderRoute): Promise<void> {
  await service(ctx, "settings").mutate(MULTI_PROVIDER_NS, [{ op: "set", path: ["providers", id], value: route }]);
}

export async function removeRoute(ctx: ServiceGetter, id: string): Promise<boolean> {
  if (!(id in configuredRoutes(ctx))) return false;
  await service(ctx, "settings").mutate(MULTI_PROVIDER_NS, [{ op: "unset", path: ["providers", id] }]);
  return true;
}

/** One short request through the profile's LLM router: whether the route answers with this model. */
export async function probeSelection(ctx: ServiceGetter, selection: ModelSelection, prompt: string, timeoutMs: number): Promise<{ ok: boolean; answer?: string; error?: string }> {
  const llm = ctx.get("llm") as { listProviders(): { id: string }[]; stream(options: unknown): AsyncIterable<Record<string, unknown>> } | undefined;
  if (llm === undefined) return { ok: false, error: "the profile mounts no LLM router" };
  if (!llm.listProviders().some((provider) => provider.id === selection.provider)) {
    return { ok: false, error: `provider "${selection.provider}" is not configured; add it with \`tack provider add ${selection.provider}\`` };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  let answer = "";
  try {
    for await (const chunk of llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort !== undefined && { reasoningEffort: selection.reasoningEffort }),
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      maxTokens: 256,
      signal,
    })) {
      if (chunk.type === "text-delta" && typeof chunk.text === "string") answer += chunk.text;
      if (chunk.type !== "finish") continue;
      const reason = chunk.reason as { kind: string; failure?: { message?: string; code?: string } };
      if (reason.kind === "error" || reason.kind === "aborted") {
        const failure = reason.failure;
        return { ok: false, error: signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : (failure?.message ?? failure?.code ?? reason.kind) };
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  return answer.trim() === "" ? { ok: false, error: "the model answered with no text" } : { ok: true, answer: answer.trim() };
}
