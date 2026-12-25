/** The one credential variable a Codex run gets back after DSH's environment scrub. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCredentialEnv, providerEnvKey } from "../../packages/codex/src/credentials.js";

const TOML = `model_provider = "proxy" # selected
model = "gpt-6-sol"

[model_providers.other]
env_key = "OTHER_TOKEN"

[model_providers."proxy"]
base_url = "https://example.invalid/v1"
env_key = 'PROXY_TOKEN'
`;

describe("@tack/codex credentials", () => {
  it("names only the selected provider's variable", () => {
    expect(providerEnvKey(TOML)).toBe("PROXY_TOKEN");
    expect(providerEnvKey('[model_providers.a]\nenv_key = "A"\n')).toBeUndefined();
    expect(providerEnvKey('[profiles.x]\nmodel_provider = "a"\n[model_providers.a]\nenv_key = "A"\n')).toBeUndefined();
    expect(providerEnvKey('model_provider = "a"\n[model_providers.a]\n# env_key = "A"\n')).toBeUndefined();
  });

  it("passes that variable alone, from the Codex home the run uses", () => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    writeFileSync(join(home, "config.toml"), TOML);
    const host = { PROXY_TOKEN: "p", OTHER_TOKEN: "o", DEEPSEEK_API_KEY: "d" };
    expect(codexCredentialEnv({ CODEX_HOME: home }, host)).toEqual({ PROXY_TOKEN: "p" });
    expect(codexCredentialEnv({}, { ...host, CODEX_HOME: home })).toEqual({ PROXY_TOKEN: "p" });
    expect(codexCredentialEnv({ CODEX_HOME: home }, {})).toEqual({});
    expect(codexCredentialEnv({ CODEX_HOME: join(home, "missing") }, host)).toEqual({});
  });
});
