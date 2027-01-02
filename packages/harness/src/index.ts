/**
 * `@tack/harness`: Tack's harness layer (docs/specs/taskforge.md §4).
 *
 * A {@link Host} loads plugins through DSH's plugin system (cordis) and runs
 * them on a switchable harness — Codex (`codex app-server`) or Claude Code
 * (Claude Agent SDK) — with the plugins' tools served over MCP. Each harness
 * also describes a headless official-CLI run for compute jobs, as plain data
 * that does not involve Tack.
 *
 * @module @tack/harness
 */
export * from "./types.js";
export { Host, HarnessService, type PluginModule, type StartOptions } from "./host.js";
export { startBridge, renderValue, BRIDGE_SERVER_NAME, type ToolBridge } from "./bridge.js";
export { CodexHarness, type CodexHarnessOptions } from "./codex/harness.js";
export { ClaudeCodeHarness, type ClaudeHarnessOptions } from "./claude/harness.js";
export { checkClaudeCode, type ClaudeCheck, type ClaudeCheckOptions } from "./claude/check.js";
export { exportAtif, HARBOR_ATIF_SCRIPT, type AtifResult } from "./atif.js";
export { claudeAccess } from "./claude/access.js";
export { turnOf } from "./claude/result.js";
export { claudeConfigDir, claudeProjectSlug, copyClaudeSession, copyCodexRollouts, hasClaudeSession } from "./record.js";
export { shellLine, quote } from "./shell.js";
export { CODEX_PROVIDER_ID, CODEX_TOKEN_ENV, accountProvider, claudeAccountEnv, codexProviderArgs } from "./account.js";
export { isQuotaError, isQuotaTurn } from "./quota.js";
