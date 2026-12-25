/**
 * The one credential Codex's selected model provider reads from the
 * environment. DSH's subprocess service drops every variable whose name looks
 * like a secret, so a provider configured with `env_key` in Codex's own
 * `config.toml` would start without its key. Only that variable is handed
 * back; every other secret stays scrubbed.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const STRING = String.raw`(?:"([^"\\]*)"|'([^']*)')`;
const HEADER = /^\s*\[+\s*([^\]]+?)\s*\]+\s*(?:#.*)?$/;

/** `env_key` of the provider `model_provider` selects in a Codex `config.toml`. */
export function providerEnvKey(toml: string): string | undefined {
  let table = "";
  let selected: string | undefined;
  const keys = new Map<string, string>();
  for (const line of toml.split(/\r?\n/)) {
    const header = HEADER.exec(line);
    if (header !== null) {
      table = header[1]!.replace(/["']/g, "").replace(/\s*\.\s*/g, ".");
      continue;
    }
    const entry = new RegExp(String.raw`^\s*(model_provider|env_key)\s*=\s*${STRING}`).exec(line);
    if (entry === null) continue;
    const value = entry[2] ?? entry[3] ?? "";
    if (entry[1] === "model_provider" && table === "") selected = value;
    if (entry[1] === "env_key") keys.set(table, value);
  }
  return selected === undefined ? undefined : keys.get(`model_providers.${selected}`) || undefined;
}

/** That variable and its value, or nothing when Codex uses its own login. `overrides` is the row's `env`. */
export function codexCredentialEnv(overrides: Record<string, string> = {}, host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const home = overrides.CODEX_HOME ?? host.CODEX_HOME ?? join(overrides.HOME ?? host.HOME ?? homedir(), ".codex");
  let toml: string;
  try {
    toml = readFileSync(join(home, "config.toml"), "utf8");
  } catch {
    return {};
  }
  const key = providerEnvKey(toml);
  const value = key === undefined ? undefined : host[key];
  return key === undefined || value === undefined ? {} : { [key]: value };
}
