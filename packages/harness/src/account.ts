/**
 * How a model account reaches each official CLI — the same route wagent uses
 * for its API accounts:
 *
 * - Codex: one managed provider, configured by `-c` overrides, whose key is
 *   read from an environment variable. Every API account uses the same
 *   provider id, so a thread started on one account resumes on another
 *   (Codex keeps the provider name a thread was created with).
 * - Claude Code: `ANTHROPIC_BASE_URL` plus the token in `ANTHROPIC_AUTH_TOKEN`
 *   (bearer) or `ANTHROPIC_API_KEY` (`x-api-key`); internal gateways also get
 *   Claude Code's own gateway switches.
 *
 * Credentials only go into a child's environment, never argv or files.
 */
import type { Account, ModelProvider } from "./types.js";

/** The Codex provider id every API account runs under. */
export const CODEX_PROVIDER_ID = "tack_api";
/** The environment variable a Codex API account's key is read from. */
export const CODEX_TOKEN_ENV = "TACK_API_TOKEN";

/** `-c key=value` overrides that make Codex use a managed Responses provider whose key is in `keyEnv`. */
export function codexProviderArgs(provider: { baseUrl: string; wireApi?: string; authHeader?: string }, keyEnv: string, id = CODEX_PROVIDER_ID): string[] {
  const prefix = `model_providers.${id}.`;
  const config: Record<string, unknown> = {
    model_provider: id,
    [`${prefix}name`]: id,
    [`${prefix}base_url`]: provider.baseUrl,
    [`${prefix}wire_api`]: provider.wireApi ?? "responses",
    [`${prefix}requires_openai_auth`]: false,
    [`${prefix}supports_websockets`]: false,
    ...(provider.authHeader === "x-api-key" ? { [`${prefix}env_http_headers.x-api-key`]: keyEnv } : { [`${prefix}env_key`]: keyEnv }),
  };
  return Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`]);
}

/** Environment for a Codex session on `account`. */
export function codexAccountEnv(account: Account): Record<string, string> {
  return { [CODEX_TOKEN_ENV]: account.token };
}

/** Claude Code's environment for an endpoint, with the token's value (sessions) or a shell reference to it (jobs). */
export function claudeAccountEnv(provider: { baseUrl: string; authHeader?: string; gateway?: boolean }, token: string): Record<string, string> {
  const xApiKey = provider.authHeader === "x-api-key";
  return {
    ANTHROPIC_BASE_URL: provider.baseUrl,
    ANTHROPIC_API_KEY: xApiKey ? token : "",
    ANTHROPIC_AUTH_TOKEN: xApiKey ? "" : token,
    ...(provider.gateway === true && { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1" }),
  };
}

/** The headless (job) form of an account: its endpoint, with the key passed as `apiKeyEnv`. */
export function accountProvider(account: Account, apiKeyEnv = CODEX_TOKEN_ENV): ModelProvider {
  return { baseUrl: account.baseUrl, apiKeyEnv, ...(account.authHeader !== undefined && { authHeader: account.authHeader }), ...(account.gateway !== undefined && { gateway: account.gateway }) };
}

const QUOTA = /usage limit|rate limit|rate_limit|quota|insufficient|exceeded|billing|credit|429|too many requests|额度|余额|限额/i;

/** Whether a model-service error means the account is out of quota (switch accounts rather than retry). */
export function isQuotaError(text: string | undefined): boolean {
  return text !== undefined && QUOTA.test(text);
}
