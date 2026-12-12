/**
 * The model account named in the config, resolved at use time. Choosing and
 * switching accounts is not Tack's job: the operator changes the config (for
 * example to another wagent account) and Tack picks the change up — solver
 * jobs at their next submission, the controller session at its next turn
 * boundary (the batch runner watches the config file).
 *
 * An account reference is either explicit (`endpoints` + `tokenFile`) or a
 * wagent account id (`wagent`), read from wagent's account registry: its
 * endpoint, and its token from wagent's private credentials file. A wagent
 * subscription account means the CLI's own login. The token is read from the
 * file when used and never recorded.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Account } from "@tack/harness";
import { envFile, type AccountRef } from "./config.js";

const WAGENT_INTERNAL_GATEWAYS = new Set(["wq", "will"]);
const WAGENT_KIND: Record<string, string> = { codex: "codex", "claude-code": "claude" };

function wagentState(env: NodeJS.ProcessEnv = process.env): string {
  return env.WAGENT_STATE_DIR?.trim() || join(homedir(), ".local", "state", "wagent");
}

function readToken(path: string, variable?: string): string {
  if (!existsSync(path)) throw new Error(`account token file ${path} does not exist`);
  if (variable !== undefined) {
    const value = envFile(path)[variable];
    if (value === undefined || value === "") throw new Error(`${variable} is not set in ${path}`);
    return value;
  }
  const value = readFileSync(path, "utf8").trim();
  if (value === "" || /[\r\n\0]/.test(value)) throw new Error(`${path} must hold one token`);
  return value;
}

function fromWagent(id: string, harness: string): Account | undefined {
  const state = wagentState();
  const registry = JSON.parse(readFileSync(join(state, "workspace.json"), "utf8")) as { accounts?: Record<string, unknown>[] | Record<string, Record<string, unknown>> };
  const accounts = Array.isArray(registry.accounts) ? registry.accounts : Object.values(registry.accounts ?? {});
  const entry = accounts.find((account) => account.id === id);
  if (entry === undefined) throw new Error(`wagent has no account ${id}`);
  if (entry.kind !== WAGENT_KIND[harness]) throw new Error(`wagent account ${id} is a ${String(entry.kind)} account, not for ${harness}`);
  if (entry.mode !== "api") return undefined; // a subscription: the CLI's own login
  if (typeof entry.endpoint !== "string" || entry.endpoint === "") throw new Error(`wagent account ${id} has no endpoint`);
  const provider = String(entry.provider ?? "");
  const options = (entry.provider_options ?? {}) as { auth_header?: string };
  const xApiKey = provider === "anthropic" || options.auth_header === "x-api-key";
  return {
    id: `wagent:${id}`,
    baseUrl: entry.endpoint,
    token: readToken(join(state, "credentials", `${id}.token`)),
    ...(xApiKey && { authHeader: "x-api-key" as const }),
    ...(WAGENT_INTERNAL_GATEWAYS.has(provider) && { gateway: true }),
  };
}

/** The account a reference names, for `harness`; undefined: the CLI's own login. */
export function resolveAccount(ref: AccountRef | undefined, harness: string): Account | undefined {
  if (ref === undefined) return undefined;
  if (ref.wagent !== undefined) return fromWagent(ref.wagent, harness);
  const baseUrl = ref.endpoints?.[harness];
  if (baseUrl === undefined) throw new Error(`the configured account has no endpoint for ${harness}`);
  if (ref.tokenFile === undefined) throw new Error("the configured account names no tokenFile");
  return {
    id: ref.id ?? new URL(baseUrl).host,
    baseUrl,
    token: readToken(ref.tokenFile, ref.tokenVar),
    ...(ref.authHeader !== undefined && { authHeader: ref.authHeader }),
    ...(ref.gateway !== undefined && { gateway: ref.gateway }),
  };
}

/** What identifies the account a reference names now (no secret): changes when the operator switches. */
export function accountKey(ref: AccountRef | undefined): string {
  return ref === undefined ? "login" : JSON.stringify(ref);
}
