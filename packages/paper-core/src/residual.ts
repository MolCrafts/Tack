/**
 * The residual experience store (§3.5): an append-only event log
 * (`residuals.jsonl`) replayed into entries.
 *
 * - `propose` is the only way an entry is created, always as `proposed`
 *   (written by distillation).
 * - `approve` requires a human decision (gate G4) bound to the hash of the
 *   entry's content; the approver identity is whatever the host supplies.
 *   A changed entry needs a new approval.
 * - `retire` takes an entry out of retrieval.
 * - Retrieval returns approved entries only, filtered by role and domain,
 *   and renders them for a role's brief. No vector search in v1.
 */
import { join } from "node:path";
import { PaperCoreError } from "./errors.js";
import type { Evidence } from "./evidence.js";
import { appendJsonl, contentHash, readJsonl } from "./util.js";

export type ResidualStatus = "proposed" | "approved" | "retired";

export interface ResidualContent {
  failure: string;
  diagnostic: string;
  remedy: string;
  scope: { domain: string; roles: string[] };
  evidence: Evidence[];
}

export interface ResidualEntry extends ResidualContent {
  id: string;
  status: ResidualStatus;
  approved_by?: string;
  approved_at?: string;
}

/** A human decision on one entry, as the host's approval gate produced it. */
export interface HumanDecision {
  decision: "approve" | "reject";
  /** Host-supplied identity of the person — never a model-filled field. */
  by: string;
  at: string;
  /** {@link residualSubjectHash} of the entry the person saw. */
  subject_hash: string;
}

type Event =
  | { op: "propose"; id: string; content: ResidualContent; by: string; at: string }
  | { op: "approve"; id: string; subject_hash: string; by: string; at: string }
  | { op: "reject"; id: string; subject_hash: string; by: string; at: string }
  | { op: "retire"; id: string; by: string; at: string; reason?: string };

/** The hash a G4 approval binds to: the entry's content (not its status). */
export function residualSubjectHash(entry: ResidualContent): string {
  const { failure, diagnostic, remedy, scope, evidence } = entry;
  return contentHash({ failure, diagnostic, remedy, scope, evidence });
}

function residualError(message: string): PaperCoreError {
  return new PaperCoreError("RESIDUAL_RULE", message);
}

function validContent(content: ResidualContent): void {
  for (const key of ["failure", "diagnostic", "remedy"] as const) {
    if (typeof content[key] !== "string" || content[key].trim() === "") throw residualError(`${key} is required`);
  }
  if (typeof content.scope?.domain !== "string" || !Array.isArray(content.scope.roles) || content.scope.roles.length === 0) {
    throw residualError("scope needs a domain and at least one role");
  }
  if (!Array.isArray(content.evidence) || content.evidence.length === 0) throw residualError("an entry needs evidence");
}

export class ResidualStore {
  readonly path: string;

  /** `dir` is the plugin's private runtime directory for experience. */
  constructor(dir: string, private readonly now: () => Date = () => new Date()) {
    this.path = join(dir, "residuals.jsonl");
  }

  private events(): Event[] {
    return readJsonl<Event>(this.path);
  }

  /** Every entry, replayed. */
  list(): ResidualEntry[] {
    const entries = new Map<string, ResidualEntry>();
    for (const event of this.events()) {
      const entry = entries.get(event.id);
      if (event.op === "propose") entries.set(event.id, { id: event.id, status: "proposed", ...event.content });
      else if (entry === undefined) continue;
      else if (event.op === "approve" && event.subject_hash === residualSubjectHash(entry)) {
        entry.status = "approved";
        entry.approved_by = event.by;
        entry.approved_at = event.at;
      } else if (event.op === "retire") entry.status = "retired";
    }
    return [...entries.values()];
  }

  get(id: string): ResidualEntry | undefined {
    return this.list().find((entry) => entry.id === id);
  }

  /** Record a distilled entry as `proposed`; returns it with a new `R###` id. */
  propose(content: ResidualContent, by: string): ResidualEntry {
    validContent(content);
    const ids = this.list().map((entry) => Number(entry.id.slice(1))).filter(Number.isInteger);
    const id = `R${String(Math.max(0, ...ids) + 1).padStart(3, "0")}`;
    appendJsonl(this.path, { op: "propose", id, content, by, at: this.now().toISOString() } satisfies Event);
    return { id, status: "proposed", ...content };
  }

  /**
   * Apply a human decision (G4). Approval requires the decision to bind the
   * entry's current content hash; a rejection is recorded and leaves the
   * entry proposed.
   */
  decide(id: string, decision: HumanDecision): ResidualEntry {
    const entry = this.get(id);
    if (entry === undefined) throw new PaperCoreError("NOT_FOUND", `no residual entry ${id}`);
    if (entry.status !== "proposed") throw residualError(`${id} is ${entry.status}; only proposed entries are decided`);
    if (typeof decision.by !== "string" || decision.by.trim() === "") throw residualError("a decision needs the approver identity from the host");
    if (decision.subject_hash !== residualSubjectHash(entry)) throw residualError(`the decision was made on other content than ${id} now holds`);
    appendJsonl(this.path, { op: decision.decision, id, subject_hash: decision.subject_hash, by: decision.by, at: decision.at } satisfies Event);
    return this.get(id)!;
  }

  retire(id: string, by: string, reason?: string): ResidualEntry {
    const entry = this.get(id);
    if (entry === undefined) throw new PaperCoreError("NOT_FOUND", `no residual entry ${id}`);
    appendJsonl(this.path, { op: "retire", id, by, at: this.now().toISOString(), ...(reason !== undefined && { reason }) } satisfies Event);
    return this.get(id)!;
  }

  /** Approved entries for a role (and domain, when given). */
  retrieve(filter: { role: string; domain?: string }): ResidualEntry[] {
    return this.list().filter(
      (entry) => entry.status === "approved" && entry.scope.roles.includes(filter.role) && (filter.domain === undefined || entry.scope.domain === filter.domain),
    );
  }
}

/** Markdown for a role's brief; empty string when there is nothing to inject. */
export function renderResiduals(entries: readonly ResidualEntry[]): string {
  if (entries.length === 0) return "";
  const lines = ["## Lessons from earlier runs", ""];
  for (const entry of entries) {
    lines.push(`- **${entry.id}** — failure: ${entry.failure}`, `  - check: ${entry.diagnostic}`, `  - do: ${entry.remedy}`);
  }
  return lines.join("\n");
}
