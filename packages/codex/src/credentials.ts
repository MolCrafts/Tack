/**
 * The one credential Codex's selected model provider reads from the
 * environment. DSH's subprocess service drops every variable whose name looks
 * like a secret, so a provider configured with `env_key` in Codex's own
 * `config.toml` would start without its key. Only that variable is handed
 * back; every other secret stays scrubbed. The same file says whether its
 * owner lets Codex work without a sandbox.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STRING = String.raw`(?:"([^"\\]*)"|'([^']*)')`;
const HEADER = /^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$/;

/** The string entries `keys` of a `config.toml`, each with the table it stands in ("" at the top). */
function* entries(toml: string, keys: string): Generator<{ table: string; key: string; value: string }> {
  const wanted = new RegExp(String.raw`^\s*(${keys})\s*=\s*${STRING}`);
  let table = "";
  for (const line of toml.split(/\r?\n/)) {
    const header = HEADER.exec(line);
    if (header !== null) {
      table = header[1]!.replace(/["']/g, "").replace(/\s*\.\s*/g, ".");
      continue;
    }
    const entry = wanted.exec(line);
    if (entry !== null) yield { table, key: entry[1]!, value: entry[2] ?? entry[3] ?? "" };
  }
}

/** `env_key` of the provider `model_provider` selects in a Codex `config.toml`. */
export function providerEnvKey(toml: string): string | undefined {
  let selected: string | undefined;
  const keys = new Map<string, string>();
  for (const { table, key, value } of entries(toml, "model_provider|env_key")) {
    if (key === "model_provider" && table === "") selected = value;
    if (key === "env_key") keys.set(table, value);
  }
  return selected === undefined ? undefined : keys.get(`model_providers.${selected}`) || undefined;
}

/** Codex's own `config.toml`; empty where there is none. */
function configToml(overrides: Record<string, string>, host: NodeJS.ProcessEnv): string {
  const home = overrides.CODEX_HOME ?? host.CODEX_HOME ?? join(overrides.HOME ?? host.HOME ?? homedir(), ".codex");
  try {
    return readFileSync(join(home, "config.toml"), "utf8");
  } catch {
    return "";
  }
}

/** Whether the person configured Codex to work without a sandbox: `sandbox_mode = "danger-full-access"`, and no approvals asked for beside it. */
export function codexUnsandboxed(host: NodeJS.ProcessEnv = process.env): boolean {
  const top = new Map([...entries(configToml({}, host), "sandbox_mode|approval_policy")].filter(({ table }) => table === "").map(({ key, value }) => [key, value]));
  return top.get("sandbox_mode") === "danger-full-access" && (top.get("approval_policy") ?? "never") === "never";
}

/** That variable and its value, or nothing when Codex uses its own login. `overrides` is the row's `env`. */
export function codexCredentialEnv(overrides: Record<string, string> = {}, host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const toml = configToml(overrides, host);
  const key = providerEnvKey(toml);
  const value = key === undefined ? undefined : host[key];
  return key === undefined || value === undefined ? {} : { [key]: value };
}
