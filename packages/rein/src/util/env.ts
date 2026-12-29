/** What the host's own git may see of this host's environment (./git.ts). Readers are sessions of Tack, which gives them theirs. */
const GIT_ENV = /^(PATH|HOME|TMPDIR|LANG|LC_ALL|DEVELOPER_DIR|(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|CURL_CA_BUNDLE|GIT_SSL_CA(INFO|PATH))$/i;

/** All the host's own git sees: where programs are, how to reach the network, and no configuration but the repository's. */
export function gitEnv(): Record<string, string> {
  const kept = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && GIT_ENV.test(entry[0]));
  return { ...Object.fromEntries(kept), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}
