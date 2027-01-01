/**
 * @tack/devkit: what Tack's development plugins share. A plain library, not a
 * plugin. Both @tack/spur and @tack/rein run inside `tack web`; their
 * terminal commands reach it through ./web-client.ts, and the server side
 * opens a native session for every run through ./sessions.ts, so whatever a
 * terminal starts is a conversation the browser lists and follows. Every
 * worker they start follows Judicious (./judicious.ts), and child processes run
 * through ./process.ts. ./git-guard.ts keeps every commit under the name git is
 * configured with.
 */
export { type AuthState, CommandError, type CommandContext, type WebClientDeps, type WebConnection, connectWeb, defaultWebClientDeps, discoverWeb, login, originOf, readAuth, startWeb, webApi, webInstances, type WebInstance, webLogPath } from "./web-client.js";
export { expandHome, resolveTackHome, TACK_HOME_DIR_NAME, TACK_HOME_ENV } from "./home.js";
export { projectDir, projectRoot, REMADE, WORK_ROOT } from "./project-dir.js";
export { agentOf, openSession, sessionCwd, sessionExists, type SessionHost, TEARDOWN } from "./sessions.js";
export { git, must, type Tree, worktrees } from "./git.js";
export { GIT_GUARD, guardGit } from "./git-guard.js";
export { delegate, type DelegateHost, type DelegateSpec, type Delegated } from "./delegate.js";
export { type ProcessOptions, type ProcessResult, runProcess } from "./process.js";
export { ActivityTracker, AGENT_ORDER, type AgentEvent, type AgentOrder, type AgentProfile, COMMAND_STALL_MIN_MS, type Tokens, type ToolUse } from "./agent-order.js";
export { classifyError, type ErrorKind, errorText, FatalRunError, isFatalMessage } from "./errors.js";
export { type Activity, type ActivityKind, commandOf, detailOf, follow, type Outcome, report, reportNative } from "./activity.js";
export { JUDICIOUS_ROOT, judiciousGuidance } from "./judicious.js";
