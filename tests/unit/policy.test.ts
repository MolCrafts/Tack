/**
 * The default and supervise compositions as `tack doctor` dumps them. Tack's
 * product policy, enforced from the reviewed runtime closure: every mounted
 * row whose package Tack decided to disable is disabled in every Tack profile,
 * and the session's agent runs on the main harness. Subagent providers sit
 * behind DSH's subagent tool: Claude Code is DSH's published plugin
 * (`subagent_claude_code`); Codex is Tack's `@tack/codex` (`subagent_codex`).
 * The supervise profile keeps those tools and turns off the supervisor's own
 * command and edit tools.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { claudeAccess } from "../../packages/harness/src/claude/access.ts";
import { threadSettings } from "../../packages/harness/src/codex/harness.ts";
import type { Permissions } from "../../packages/harness/src/types.ts";
import { readClosureFile } from "../../scripts/runtime-closure.ts";
import { parseDumpRows, spawnTack, tempHome, type DumpRow } from "../helpers.js";

const closure = readClosureFile();
const disabledPackages = new Set(
  Object.entries(closure.packages)
    .filter(([, review]) => review.decision === "disable")
    .map(([name]) => name),
);

let home: string;
const dumps = new Map<string, { rows: DumpRow[]; stderr: string }>();

beforeAll(async () => {
  home = tempHome();
  for (const profile of ["default", "supervise"]) {
    const result = await spawnTack(["doctor", "--dump-config", "--profile", profile], { home });
    expect(result.code, result.stderr).toBe(0);
    dumps.set(profile, { rows: parseDumpRows(result.stdout), stderr: result.stderr });
  }
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

function row(profile: string, id: string): DumpRow {
  const found = dumps.get(profile)!.rows.find((candidate) => candidate.id === id);
  expect(found, `${profile} is missing ${id}`).toBeDefined();
  return found!;
}

const SUBAGENTS = [
  { providerId: "tack-claude-code", provider: "@tack/claude", toolId: "tool-subagent-claude-code", providerName: "claude-code", toolName: "subagent_claude_code" },
  { providerId: "subagent-codex", provider: "@tack/codex", toolId: "tool-subagent-codex", providerName: "codex", toolName: "subagent_codex" },
  { providerId: "subagent-rein", provider: "@tack/codex", toolId: "tool-subagent-rein", providerName: "rein", toolName: "subagent_rein" },
] as const;

describe("closure review", () => {
  it("reviews telemetry export, product analytics, and session-log upload as disabled", () => {
    const families = Object.keys(closure.packages).filter((name) => /-otel$|analytics|session-log-deepseek|settings-session-log/.test(name));
    expect(families.length).toBeGreaterThan(0);
    expect(families.filter((name) => !disabledPackages.has(name))).toEqual([]);
  });
});

describe.each(["default", "supervise"])("profile %s", (profile) => {
  it("composes without patch warnings", () => {
    expect(dumps.get(profile)!.stderr.trim()).toBe("");
  });

  it("disables every row whose package Tack decided to disable", () => {
    const offending = dumps
      .get(profile)!
      .rows.filter((row) => row.name !== undefined && disabledPackages.has(row.name.split("/").slice(0, 2).join("/")))
      .filter((row) => row.disabled !== "true")
      .map((row) => `${row.id} (${row.name})`);
    expect(offending).toEqual([]);
  });

  it("runs the session's agent on the main harness, not DeepSeek's router", () => {
    const rows = dumps.get(profile)!.rows;
    expect(rows.find((candidate) => candidate.id === "agent-default-model")?.lines).toContain("    provider: codex");
    expect(rows.find((candidate) => candidate.id === "tack-main")?.disabled).not.toBe("true");
    expect(rows.find((candidate) => candidate.id === "llm-deepseek")?.disabled).toBe("true");
  });

  it("loads each official subagent plugin's provider and tool", () => {
    expect(row(profile, "subagent-claude-code").disabled).toBe("true");
    for (const plugin of SUBAGENTS) {
      expect(row(profile, plugin.providerId).name).toBe(plugin.provider);
      expect(row(profile, plugin.providerId).disabled).toBeUndefined();
      if (plugin.providerId === "subagent-rein") expect(row(profile, plugin.providerId).lines.join("\n")).toContain("readOnly: true");
      const tool = row(profile, plugin.toolId);
      expect(tool.name).toBe("@deepseek-ai/dsh-tool-subagent");
      expect(tool.disabled).toBeUndefined();
      const text = tool.lines.join("\n");
      expect(text).toContain(`provider: ${plugin.providerName}`);
      expect(text).toContain(`toolName: ${plugin.toolName}`);
      expect(text).toContain("maxDepth: provider-managed");
    }
  });
});

describe("supervise profile", () => {
  it("does not let the supervisor edit or run commands", () => {
    for (const id of ["tool-bash", "tool-pwsh", "tool-subagent", "tool-subagent-fork"]) {
      expect(row("supervise", id).disabled).toBe("true");
    }
  });

  it("binds the engine itself to read-only, whichever it is, and leaves the default profile's alone", () => {
    const rowPermissions = (profile: string) => /^\s+permissions: (\S+)$/m.exec(row(profile, "tack-main").lines.join("\n"))?.[1];
    expect(rowPermissions("default")).toBeUndefined();
    const permissions = rowPermissions("supervise") as Permissions;
    expect(permissions).toBe("read-only");
    expect(threadSettings({ cwd: "/w", instructions: "", permissions })).toMatchObject({ sandbox: "read-only", approvalPolicy: "never" });
    const claude = claudeAccess(permissions, "/w", "mcp__tack__");
    for (const tool of ["Bash", "Write", "Edit", "NotebookEdit"]) expect(claude.tools).not.toContain(tool);
    expect(claude.permissionMode).not.toBe("plan"); // it would stop the bridged subagent tools
  });

  it("registers the official tools and keeps the supervisor from running commands", async () => {
    const tmp = mkdtempSync(join(home, "tmp-"));
    const mask = row("supervise", "tack-tool-mask");
    expect(mask.name).toBe("@tack/plugins/tool-mask");
    const deny = mask.lines.join("\n");
    for (const part of ["deny:", "write", "edit"]) expect(deny).toContain(part);
    const result = await spawnTack(["doctor", "--profile", "supervise", "--tools"], { home, tmp });
    expect(result.code, result.stderr).toBe(0);
    const tools = result.stdout.split("\n");
    expect(tools).toContain("subagent_claude_code");
    expect(tools).toContain("subagent_codex");
    expect(tools).toContain("subagent_rein");
    expect(tools).toContain("read");
    // `write` and `edit` stay registered because they share a row with `read`.
    // The tool mask above hides them from the supervisor.
    for (const hidden of ["bash", "delegate", "subagent"]) expect(tools).not.toContain(hidden);
    // The patch file of that boot is not left in the temporary directory.
    expect(readdirSync(tmp).filter((name) => name.startsWith("tack-"))).toEqual([]);
  });
});
