/** `tack check`: target parsing, the profile's roles, and how a probe becomes a verdict. */
import { describe, expect, it } from "@rstest/core";
import { formatCheck, parseTarget, profileTargets, runCheck, type Probes } from "../../packages/tack/src/check.ts";
import { findSubagentRows } from "../../packages/tack/src/runtime/dsh.ts";
import { childEnv } from "../../packages/harness/src/claude/check.ts";

describe("tack check", () => {
  it("parses main, backends with or without a model, and DSH routes", () => {
    expect(parseTarget("main")).toEqual({ kind: "main", label: "main" });
    expect(parseTarget("codex")).toEqual({ kind: "codex", label: "codex" });
    expect(parseTarget("codex/gpt-6.2-astra")).toEqual({ kind: "codex", label: "codex", model: "gpt-6.2-astra" });
    expect(parseTarget("claude/claude-fable-5-2")).toEqual({ kind: "claude-code", label: "claude-code", model: "claude-fable-5-2" });
    expect(parseTarget("anthropic/claude-fable-5-2")).toEqual({ kind: "main", label: "anthropic/claude-fable-5-2", selection: { provider: "anthropic", model: "claude-fable-5-2" } });
    expect(() => parseTarget("deepseek")).toThrow(/not main/);
  });

  it("finds the enabled subagent rows, inside presets too, and turns them into checks with their models", () => {
    const rows = findSubagentRows([
      { id: "subagent-codex", name: "@tack/codex", config: { model: "gpt-6.3-astra", effort: "high", env: { A: "1" } } },
      { id: "subagent-claude-code", name: "@deepseek-ai/dsh-subagent-claude-code", config: { permissionMode: "auto" } },
      { id: "off", name: "@tack/codex", disabled: true },
      { id: "preset", name: "@deepseek-ai/dsh-agent-preset", config: { plugins: [{ id: "spawn", name: "@deepseek-ai/dsh-subagent-spawn-in-process" }] } },
    ]);
    expect(rows.map((row) => [row.id, row.kind])).toEqual([["subagent-codex", "codex"], ["subagent-claude-code", "claude-code"], ["spawn", "spawn"]]);
    expect(profileTargets(rows)).toEqual([
      { kind: "main", label: "main" },
      { kind: "codex", label: "subagent codex", model: "gpt-6.3-astra", effort: "high", env: { A: "1" } },
      { kind: "claude-code", label: "subagent claude-code" },
    ]);
  });

  it("says when a Codex model is not offered to the login, and lists what is", async () => {
    const probes: Probes = {
      main: async () => ({ model: "deepseek-official/deepseek-v4", ok: true, answer: "OK" }),
      codex: async () => ({ version: "0.174.0", offered: [{ id: "gpt-6.2-sol", isDefault: true }, { id: "gpt-6.2-astra", isDefault: false }], ok: false, error: "model not supported" }),
      claude: async () => ({ ok: true, answer: "OK", model: "claude-fable-5-2", version: "2.1.323" }),
    };
    const codex = await runCheck(parseTarget("codex/gpt-6.3-astra"), probes);
    expect(codex.ok).toBe(false);
    expect(codex.error).toBe("gpt-6.3-astra is not offered to this Codex login — model not supported");
    expect(formatCheck(codex)).toContain("gpt-6.2-sol (default), gpt-6.2-astra");
    const claude = await runCheck(parseTarget("claude-code/claude-fable-5-2"), probes);
    expect(claude).toMatchObject({ ok: true, model: "claude-fable-5-2", answer: "OK" });
    const thrown = await runCheck(parseTarget("main"), { ...probes, main: async () => { throw new Error("boom"); } });
    expect(thrown).toMatchObject({ ok: false, error: "boom" });
  });

  it("gives Claude Code the environment DSH would: no inherited credentials, the row's overlay on top", () => {
    expect(childEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "k", GH_TOKEN: "t", HOME: "/h" }, { ANTHROPIC_API_KEY: "row" })).toEqual({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "row" });
  });
});
