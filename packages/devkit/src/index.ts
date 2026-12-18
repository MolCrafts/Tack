/**
 * @tack/devkit: what Tack's development plugins share. A plain library, not a
 * plugin. Both @tack/autodev and @tack/superagent run inside `tack web`; their
 * terminal commands reach it through ./web-client.ts, and the server side
 * opens a native session for every run through ./sessions.ts, so whatever a
 * terminal starts is a conversation the browser lists and follows. Every
 * worker they start follows Judicious (./judicious.ts).
 */
export { CommandError, type CommandContext, type WebClientDeps, type WebConnection, connectWeb, defaultWebClientDeps, discoverWeb, startWeb, webApi, webInstances, type WebInstance, webLogPath } from "./web-client.js";
export { agentOf, openSession, type SessionHost } from "./sessions.js";
export { JUDICIOUS_ROOT, judiciousGuidance } from "./judicious.js";
export { REVIEW_SERVICE, type Reviewer, type ReviewRequest, type Finding, type Feedback } from "./review.js";
