/**
 * What a child process may see of this host's environment. A worker, or a hook
 * of the repository, gets no variable whose name looks like a credential; a
 * worker keeps the ones its own CLI logs in with. The host's own git gets a
 * short list and nothing else (./git.ts).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Driver } from "../core/model.js";

type Env = Record<string, string>;

/** Credential-shaped names (the shapes DSH's `scrubbedParentEnv` drops, and a few more), and the ways to reach an agent that holds one. */
const CREDENTIAL = /KEY|TOKEN|SECRET|PASSW|PASSPHRASE|CREDENTIAL|_PAT$|^SSH_AUTH_SOCK$|_ASKPASS$|^SUPERAGENT_GITHUB_/i;

const LOGIN: Record<Driver, RegExp> = {
  codex: /^(OPENAI_API_KEY|CODEX_API_KEY)$/,
  claude: /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/,
};
/** Claude Code on Bedrock or Vertex logs in with the cloud's credentials. */
const CLOUD_LOGIN: readonly [string, RegExp][] = [
  ["CLAUDE_CODE_USE_BEDROCK", /^AWS_/],
  ["CLAUDE_CODE_USE_VERTEX", /^GOOGLE_APPLICATION_CREDENTIALS$/],
];

/** The variables Codex's own config names as the key of a model provider (`env_key = "…"`). */
function codexProviderKeys(host: NodeJS.ProcessEnv): string[] {
  try {
    const config = readFileSync(join(host.CODEX_HOME ?? join(host.HOME ?? homedir(), ".codex"), "config.toml"), "utf8");
    return [...config.matchAll(/^\s*env_key\s*=\s*["']([^"']+)["']/gm)].map((match) => match[1]!);
  } catch {
    return []; // no config: Codex uses its own login
  }
}

/** The host environment without credentials, plus `extra`. With `worker`, that CLI's own login stays. */
export function workerEnv(extra: Env = {}, worker?: Driver, host: NodeJS.ProcessEnv = process.env): Env {
  const providerKeys = worker === "codex" ? codexProviderKeys(host) : [];
  const login = (name: string): boolean =>
    worker !== undefined &&
    (LOGIN[worker].test(name) || providerKeys.includes(name) || (worker === "claude" && CLOUD_LOGIN.some(([on, names]) => Boolean(host[on]) && names.test(name))));
  const kept = Object.entries(host).filter((entry): entry is [string, string] => entry[1] !== undefined && (!CREDENTIAL.test(entry[0]) || login(entry[0])));
  return { ...Object.fromEntries(kept), ...extra };
}

const GIT_ENV = /^(PATH|HOME|TMPDIR|LANG|LC_ALL|DEVELOPER_DIR|(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|CURL_CA_BUNDLE|GIT_SSL_CA(INFO|PATH))$/i;

/** All the host's own git sees: where programs are, how to reach the network, and no configuration but the repository's. */
export function gitEnv(): Env {
  const kept = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && GIT_ENV.test(entry[0]));
  return { ...Object.fromEntries(kept), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}
