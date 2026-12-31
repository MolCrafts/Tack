/** The one credential variable a Codex run gets back after DSH's environment scrub. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCredentialEnv, codexUnsandboxed, providerEnvKey } from "../../packages/codex/src/credentials.js";
import { followCodexConfig, unsandboxed } from "../../packages/codex/src/sandbox.js";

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

describe("a Codex configured to work without a sandbox", () => {
  const told = (toml: string): NodeJS.ProcessEnv => {
    const home = mkdtempSync(join(tmpdir(), "codex-home-"));
    writeFileSync(join(home, "config.toml"), toml);
    return { CODEX_HOME: home };
  };
  const FULL = 'sandbox_mode = "danger-full-access"\napproval_policy = "never"\n';

  it("is one whose config.toml says so at the top, and asks for no approvals", () => {
    expect(codexUnsandboxed(told(FULL + TOML))).toBe(true);
    expect(codexUnsandboxed(told('sandbox_mode = "danger-full-access"\n'))).toBe(true);
    expect(codexUnsandboxed(told('sandbox_mode = "danger-full-access"\napproval_policy = "on-request"\n'))).toBe(false);
    for (const toml of ["", TOML, 'sandbox_mode = "workspace-write"\n', `[profiles.x]\n${FULL}`, `# ${FULL}`]) expect(codexUnsandboxed(told(toml)), toml).toBe(false);
    expect(codexUnsandboxed({ CODEX_HOME: "/nonexistent" })).toBe(false);
  });

  it("gets no sandbox from Tack either, unless the person told Tack otherwise", () => {
    const env = told(FULL);
    followCodexConfig(env);
    expect([env.DSH_PERMISSION_MODE, unsandboxed(env)]).toEqual(["danger-full-access", true]);
    const own = { ...told(FULL), DSH_PERMISSION_MODE: "workspace-write" };
    followCodexConfig(own);
    expect([own.DSH_PERMISSION_MODE, unsandboxed(own)]).toEqual(["workspace-write", false]);
    const none = told(TOML);
    followCodexConfig(none);
    expect(none.DSH_PERMISSION_MODE).toBeUndefined();
  });
});
