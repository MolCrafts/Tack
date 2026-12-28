/**
 * Attach: owner-only `attach.*` Remote methods that let a coding agent
 * drive the same native Sessions a DSH web host shows. Each request is the
 * single `request` argument of its method. The contract uses only DSH's own
 * Session model, so the same client works on every DSH distribution that
 * loads this plugin (Tack, WiSE, ...).
 */

/** Who answers questions, plan reviews and tool approvals raised by a Session. */
export type AttachRoute = "agent" | "browser"

export interface AttachCatalog {
  readonly version: 1
  readonly workspaces: readonly { readonly id: string; readonly title: string; readonly path: string }[]
  /** Native Agent presets ("modes"), including presets other plugins register. */
  readonly modes: readonly { readonly id: string; readonly name: string; readonly description?: string; readonly default: boolean; readonly available: boolean }[]
  readonly permissionPresets: readonly { readonly id: string; readonly name: string; readonly description?: string }[]
  readonly models: readonly { readonly provider: string; readonly providerName: string; readonly model: string; readonly name: string }[]
  readonly defaultModel: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null
}

export interface AttachStartRequest {
  /**
   * Optional caller-minted identities (`session-<uuid>`, UUID). Resending the
   * request with both returns the original receipt once its prompt was
   * accepted instead of creating a second Session; omit them for a fire-once start.
   */
  readonly sessionId?: string
  readonly requestId?: string
  /** Registered workspace id, or an absolute directory path. */
  readonly workspace: string
  /** Register `workspace` as a new native workspace when it is an unregistered directory. */
  readonly createWorkspace?: boolean
  readonly prompt: string
  readonly title?: string
  /** Native Agent preset id; defaults to the registry default. */
  readonly mode?: string
  /** Enter native plan mode before the first prompt. */
  readonly planMode?: boolean
  readonly permissionPreset?: string
  readonly model?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }
  /** Defaults to `agent`: the caller answers interactions until it hands them to the browser. */
  readonly route?: AttachRoute
}

export interface AttachStartReceipt {
  readonly version: 1
  readonly sessionId: string
  readonly workspaceId: string
  readonly mode: string
  readonly planMode: boolean
  readonly route: AttachRoute
}

export interface AttachQuestionInteraction {
  readonly id: string
  readonly kind: "question"
  /** `plan-review` when the question is a native `exit_plan_mode` review. */
  readonly intent: "plan-review" | null
  /** `held`: waiting on this API; `continued`: a timed question now answerable as a late reply. */
  readonly state: "held" | "continued"
  readonly createdAt: string
  readonly questions: readonly {
    readonly id: string
    readonly header?: string
    readonly question: string
    readonly detail?: string
    readonly multiSelect: boolean
    readonly options: readonly { readonly label: string; readonly description?: string }[]
    /** For plan reviews, the option label that approves the plan. */
    readonly approve?: string
  }[]
}

export interface AttachApprovalInteraction {
  readonly id: string
  readonly kind: "approval"
  readonly state: "held"
  readonly createdAt: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly options: readonly ["allow", "reject"]
}

export type AttachInteraction = AttachQuestionInteraction | AttachApprovalInteraction

/** Condensed Session log entries an agent can read without native event knowledge. */
export type AttachEntry =
  | { readonly seq: number; readonly kind: "user"; readonly text: string }
  | { readonly seq: number; readonly kind: "assistant"; readonly text: string }
  | { readonly seq: number; readonly kind: "thinking"; readonly text: string }
  | { readonly seq: number; readonly kind: "tool-call"; readonly callId: string; readonly name: string; readonly input: string }
  | { readonly seq: number; readonly kind: "tool-result"; readonly callId: string; readonly isError: boolean; readonly output: string }
  | { readonly seq: number; readonly kind: "turn-end"; readonly reason: string }
  | { readonly seq: number; readonly kind: "plan-mode"; readonly active: boolean }

export interface AttachSessionState {
  readonly version: 1
  readonly sessionId: string
  readonly title: string | null
  readonly mode: string | null
  /** `waiting` means at least one interaction needs an answer. */
  readonly status: "running" | "waiting" | "idle"
  readonly planMode: { readonly active: boolean; readonly pending: boolean } | null
  readonly route: AttachRoute
  readonly interactions: readonly AttachInteraction[]
  /** How the newest turn that ended after `after` ended (`completed`, `aborted`, `error`, `max-tokens`, …); null when none did. It looks at the whole log, not only at `entries`. */
  readonly outcome: string | null
  /** The first entries after `after`, oldest first. */
  readonly entries: readonly AttachEntry[]
  /** More entries follow: read again with `after` set to `cursor`. */
  readonly truncated: boolean
  /** Pass back as `after` to read only newer entries. */
  readonly cursor: number
}

export interface AttachMessageRequest {
  readonly text: string
  /** `queue` (default) waits for the current turn; `steer` joins it at the next step. */
  readonly delivery?: "queue" | "steer"
}

/**
 * Either a complete `answers` batch, or the single-question shorthand
 * `selected`/`custom`; approvals take `decision`.
 */
export interface AttachAnswerRequest {
  readonly answers?: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[]
  readonly selected?: readonly string[]
  readonly custom?: string
  readonly decision?: "allow" | "reject"
}

export interface AttachSessionRequest {
  readonly sessionId: string
}

export interface AttachReadRequest {
  readonly sessionId: string
  /** Return only entries after this cursor; omit for the whole condensed log. */
  readonly after?: number
}

export interface AttachWaitRequest {
  readonly sessionId: string
  readonly after?: number
  /** Default 30000, at most 60000. */
  readonly timeoutMs?: number
}

export interface AttachSendRequest extends AttachMessageRequest {
  readonly sessionId: string
}

export interface AttachPlanModeRequest {
  readonly sessionId: string
  readonly active: boolean
}

export interface AttachRouteRequest {
  readonly sessionId: string
  readonly route: AttachRoute
}

export interface AttachInteractionAnswerRequest extends AttachAnswerRequest {
  readonly sessionId: string
  readonly interactionId: string
}

export interface AttachMessageReceipt { readonly version: 1; readonly sessionId: string; readonly accepted: true }
export interface AttachPlanModeReceipt { readonly version: 1; readonly sessionId: string; readonly active: boolean; readonly outcome: string }
export interface AttachRouteReceipt { readonly version: 1; readonly sessionId: string; readonly route: AttachRoute }
export interface AttachAnswerReceipt { readonly version: 1; readonly sessionId: string; readonly interactionId: string; readonly answered: true }
export interface AttachStopReceipt { readonly version: 1; readonly sessionId: string; readonly stopped: boolean }

/** A JSON value, as tool arguments, results and schemas cross the Remote boundary. */
export type AttachJson = null | boolean | number | string | readonly AttachJson[] | { readonly [key: string]: AttachJson }

export interface AttachListRequest {
  /** A registered workspace id or an absolute directory: only Sessions working inside it. */
  readonly workspace?: string
  /** Case-insensitive substring of the title. */
  readonly query?: string
  /** `waiting`: at least one interaction is held for the caller; `live`: loaded in this host. */
  readonly status?: "waiting" | "live"
  /** Include subagent child Sessions (default false). */
  readonly includeSubagents?: boolean
  /** Default 50, at most 200; newest first. */
  readonly limit?: number
  readonly offset?: number
}

export interface AttachSessionSummary {
  readonly sessionId: string
  readonly title: string | null
  /** ISO-8601. */
  readonly createdAt: string
  readonly cwd: string | null
  /** The registered workspace whose directory holds `cwd`, if any. */
  readonly workspaceId: string | null
  readonly live: boolean
  readonly parentSession: string | null
  readonly subagent: boolean
  readonly route: AttachRoute
  /** Interactions held for the caller. */
  readonly waiting: number
}

export interface AttachSessionList {
  readonly version: 1
  readonly sessions: readonly AttachSessionSummary[]
  readonly total: number
  /** Pass as `offset` for the next page; null on the last. */
  readonly nextOffset: number | null
}

export interface AttachJob {
  readonly id: string
  /** The producer: `bash`, `compute`, `autodev`, `research`, … */
  readonly kind: string
  readonly label: string
  readonly status: string
  readonly progress?: string
  readonly detail?: string
  readonly startedAt: string
  readonly finishedAt?: string
}

export interface AttachJobs { readonly version: 1; readonly sessionId: string; readonly jobs: readonly AttachJob[] }

export interface AttachTool {
  readonly name: string
  readonly description: string
  /** JSON Schema of the arguments, as the Session's agent sees it. */
  readonly parameters: { readonly [key: string]: AttachJson }
}

export interface AttachTools { readonly version: 1; readonly sessionId: string; readonly tools: readonly AttachTool[] }

export interface AttachInvokeRequest {
  readonly sessionId: string
  /** A tool the Session's agent can see (`listAgentTools`). */
  readonly tool: string
  /** The tool's arguments; JSON. */
  readonly arguments?: { readonly [key: string]: AttachJson }
}

export interface AttachInvokeResult {
  readonly version: 1
  readonly sessionId: string
  readonly tool: string
  readonly isError: boolean
  /** What the model would read. */
  readonly text: string
  /** The tool's structured value (success) or presentation meta, when it has one. */
  readonly value?: AttachJson
  readonly error?: { readonly code: string; readonly message: string }
}

export interface AttachMethodDescription {
  readonly name: string
  readonly summary: string
  /** JSON Schema of the single `request` argument; null for a method without one. */
  readonly request: { readonly [key: string]: AttachJson } | null
}

export interface AttachDescription {
  readonly version: 1
  /** The attach API's revision; 2 adds sessions, jobs, tools and this description. */
  readonly api: 2
  readonly namespace: "attach"
  readonly methods: readonly AttachMethodDescription[]
  readonly errors: readonly { readonly code: string; readonly meaning: string }[]
}
