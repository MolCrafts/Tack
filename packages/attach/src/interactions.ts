import { randomUUID } from "node:crypto"
import type { AttachInteraction, AttachRoute, AttachQuestionInteraction } from "./contract.js"

type Option = { label: string; description?: string }
type Question = { id: string; question: string; detail?: string; header?: string; options?: Option[]; multiSelect?: boolean;
  intent?: { kind: string; approve: string } }
export type QuestionAnswer = { answers: { id: string; selected: string[]; custom?: string }[] }
type ApprovalOutcome = "allowed-once" | "rejected" | "cancelled" | "unavailable"
type AgentLike = { readonly id: string }
type QuestionRequest = { questions: Question[]; agent?: AgentLike; signal?: AbortSignal }
type ApprovalRequest = { agent: AgentLike; toolName: string; callId?: string; reason?: string; signal?: AbortSignal }

type Held =
  | { kind: "question"; view: AttachQuestionInteraction; questions: Question[]; settle(answer: QuestionAnswer): void; delegate(): void }
  | { kind: "approval"; view: AttachInteraction; settle(outcome: ApprovalOutcome): void; delegate(): void }

/** The parts of the plugin context the broker uses. */
export interface InteractionContext {
  on(name: string, listener: unknown, options: { prepend: boolean }): () => void
  effect(execute: () => () => void, label: string): unknown
}

export class AttachError extends Error {
  constructor(readonly code: "bad-request" | "not-found" | "conflict" | "unavailable", message: string, options?: ErrorOptions) {
    super(message, options); this.name = "AttachError"
  }
}

export const questionView = (id: string, state: "held" | "continued", questions: readonly Question[], createdAt = new Date()): AttachQuestionInteraction => {
  const intent = questions.find(question => question.intent?.kind === "plan-review") ? "plan-review" as const : null
  return { id, kind: "question", intent, state, createdAt: createdAt.toISOString(), questions: questions.map(question => ({
    id: question.id, question: question.question, multiSelect: question.multiSelect === true,
    options: (question.options ?? []).map(option => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })),
    ...(question.header === undefined ? {} : { header: question.header }),
    ...(question.detail === undefined ? {} : { detail: question.detail }),
    ...(question.intent?.kind === "plan-review" ? { approve: question.intent.approve } : {}),
  })) }
}

/**
 * Check one answer batch against the exact questions it answers: every question
 * once, labels from its own options, and a single label unless multi-select.
 */
export function validateAnswer(questions: readonly Question[], answer: QuestionAnswer): QuestionAnswer {
  const ids = new Set(answer.answers.map(item => item.id))
  if (ids.size !== answer.answers.length || ids.size !== questions.length || questions.some(question => !ids.has(question.id)))
    throw new AttachError("bad-request", "Answer each question of the interaction exactly once")
  return { answers: questions.map(question => {
    const item = answer.answers.find(entry => entry.id === question.id)!
    const labels = new Set((question.options ?? []).map(option => option.label))
    const selected = [...item.selected]
    if (selected.some(label => !labels.has(label)) || new Set(selected).size !== selected.length)
      throw new AttachError("bad-request", `Question ${question.id} only accepts its own option labels`)
    if (!question.multiSelect && selected.length > 1) throw new AttachError("bad-request", `Question ${question.id} takes one option`)
    const custom = item.custom?.trim() ? item.custom : undefined
    if (!selected.length && custom === undefined) throw new AttachError("bad-request", `Question ${question.id} needs an option or custom text`)
    if (!question.multiSelect && selected.length && custom !== undefined)
      throw new AttachError("bad-request", `Question ${question.id} takes either one option or custom text`)
    return { id: question.id, selected, ...(custom === undefined ? {} : { custom }) }
  }) }
}

/**
 * Holds native questions, plan reviews and tool approvals for Sessions routed
 * to the agent API. Other Sessions fall straight through to the browser
 * answerer, and a hand-off delegates every held request to it unchanged.
 */
export class AttachInteractions {
  private readonly routes = new Map<string, AttachRoute>()
  private readonly held = new Map<string, Map<string, Held>>()
  private readonly changed = new Set<() => void>()

  constructor(ctx: InteractionContext) {
    const events = ctx
    // Prepended so the agent answers before the gateway forwards the request to browsers.
    events.on("user-questions/request", ((request: QuestionRequest, next: () => Promise<QuestionAnswer>) => {
      const id = request.agent?.id
      if (id === undefined || this.route(id) !== "agent") return next()
      return this.holdQuestion(id, request, next)
    }) as never, { prepend: true })
    events.on("approval/request", ((request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) => {
      if (this.route(request.agent.id) !== "agent") return next()
      return this.holdApproval(request, next)
    }) as never, { prepend: true })
    ctx.effect(() => () => {
      for (const id of [...this.held.keys()]) this.setRoute(id, "browser")
      this.routes.clear()
    }, "attach: release agent-held interactions")
  }

  route(sessionId: string): AttachRoute { return this.routes.get(sessionId) ?? "browser" }

  /** Route future interactions; switching to the browser also delegates everything held. */
  setRoute(sessionId: string, route: AttachRoute) {
    if (route === "agent") this.routes.set(sessionId, route)
    else {
      this.routes.delete(sessionId)
      for (const entry of [...this.held.get(sessionId)?.values() ?? []]) entry.delegate()
    }
    this.notify()
  }

  list(sessionId: string): AttachInteraction[] {
    return [...this.held.get(sessionId)?.values() ?? []].map(entry => entry.view)
  }

  find(sessionId: string, id: string) { return this.held.get(sessionId)?.get(id) }

  answerQuestion(sessionId: string, id: string, answer: QuestionAnswer) {
    const entry = this.find(sessionId, id)
    if (entry?.kind !== "question") throw new AttachError("not-found", "No held question has this id")
    entry.settle(validateAnswer(entry.questions, answer))
  }

  decideApproval(sessionId: string, id: string, decision: "allow" | "reject") {
    const entry = this.find(sessionId, id)
    if (entry?.kind !== "approval") throw new AttachError("not-found", "No held approval has this id")
    entry.settle(decision === "allow" ? "allowed-once" : "rejected")
  }

  /** Resolve once any interaction or route changes, or when the signal aborts. */
  changedSince(signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const done = () => { this.changed.delete(done); signal.removeEventListener("abort", done); resolve() }
      this.changed.add(done); signal.addEventListener("abort", done, { once: true })
    })
  }

  private notify() { for (const listener of [...this.changed]) listener() }

  private add(sessionId: string, id: string, entry: Held) {
    const rows = this.held.get(sessionId) ?? new Map<string, Held>()
    rows.set(id, entry); this.held.set(sessionId, rows); this.notify()
  }

  private remove(sessionId: string, id: string) {
    const rows = this.held.get(sessionId)
    if (!rows?.delete(id)) return false
    if (!rows.size) this.held.delete(sessionId)
    this.notify()
    return true
  }

  private holdQuestion(sessionId: string, request: QuestionRequest, next: () => Promise<QuestionAnswer>) {
    return new Promise<QuestionAnswer>((resolve, reject) => {
      const id = "question-" + randomUUID(), signal = request.signal
      const finish = () => { signal?.removeEventListener("abort", aborted); return this.remove(sessionId, id) }
      const aborted = () => { if (finish()) reject(signal?.reason ?? new Error("The question was withdrawn")) }
      this.add(sessionId, id, { kind: "question", questions: request.questions, view: questionView(id, "held", request.questions),
        settle: answer => { if (finish()) resolve(answer) },
        delegate: () => { if (finish()) next().then(resolve, reject) } })
      if (signal?.aborted) aborted(); else signal?.addEventListener("abort", aborted, { once: true })
    })
  }

  private holdApproval(request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) {
    const sessionId = request.agent.id
    return new Promise<ApprovalOutcome>(resolve => {
      const id = "approval-" + randomUUID(), signal = request.signal
      const finish = () => { signal?.removeEventListener("abort", aborted); return this.remove(sessionId, id) }
      const aborted = () => { if (finish()) resolve("cancelled") }
      const view: AttachInteraction = { id, kind: "approval", state: "held", createdAt: new Date().toISOString(),
        toolName: request.toolName, options: ["allow", "reject"],
        ...(request.callId === undefined ? {} : { callId: request.callId }), ...(request.reason === undefined ? {} : { reason: request.reason }) }
      this.add(sessionId, id, { kind: "approval", view,
        settle: outcome => { if (finish()) resolve(outcome) },
        delegate: () => { if (finish()) next().then(resolve, () => resolve("unavailable")) } })
      if (signal?.aborted) aborted(); else signal?.addEventListener("abort", aborted, { once: true })
    })
  }
}
