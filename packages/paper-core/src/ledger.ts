/**
 * The finding / response / resolution / approval ledger (§3.4, §7.2):
 * `ledger.jsonl` at the bundle root, append-only, fully replayable by code.
 *
 * Rules enforced on append (and re-checked by {@link replayLedger}):
 * - `seq` is assigned here: 1, 2, 3, … without gaps.
 * - A finding id is unique; source and severity come from fixed vocabularies.
 * - A response and a resolution must name an existing finding.
 * - A resolution is written only by a non-author: its `by` must differ from
 *   the finding's `by`, from every response author of that finding, and from
 *   every identity the caller declares as an author of the bundle.
 * - A resolution's evidence must verify (§3.3) against the current — that is,
 *   revised — content at the time it is written.
 * - An approval records the gate, the hash of what was approved, the
 *   decision, and the host-supplied identity. It is valid only while the
 *   subject hash still matches (§7.2).
 * - A finding's status is its latest resolution's label (`open` without one);
 *   any `critical` finding not `resolved` blocks the bundle.
 */
import { PaperCoreError } from "./errors.js";
import { type Evidence, evidenceCheck, type EvidenceRoots } from "./evidence.js";
import { appendJsonl, readJsonl } from "./util.js";

export type FindingSource = "review" | "critic" | "judge" | "trial" | "cheat" | "human" | "env";
export const FINDING_SOURCES: readonly FindingSource[] = ["review", "critic", "judge", "trial", "cheat", "human", "env"];
export type Severity = "critical" | "major" | "minor";
export const SEVERITIES: readonly Severity[] = ["critical", "major", "minor"];
export type ResolutionLabel = "resolved" | "partial" | "unresolved";
export const RESOLUTION_LABELS: readonly ResolutionLabel[] = ["resolved", "partial", "unresolved"];

interface Stamp {
  seq: number;
  at: string;
  by: string;
}

export interface FindingEntry extends Stamp {
  type: "finding";
  id: string;
  source: FindingSource;
  severity: Severity;
  criterion?: string;
  text: string;
  evidence: Evidence[];
}

export interface ResponseEntry extends Stamp {
  type: "response";
  finding: string;
  text: string;
  /** Changed locations, as `file:` refs. */
  changes: string[];
}

export interface ResolutionEntry extends Stamp {
  type: "resolution";
  finding: string;
  label: ResolutionLabel;
  evidence: Evidence[];
}

export interface ApprovalEntry extends Stamp {
  type: "approval";
  gate: string;
  subject_hash: string;
  decision: "approve" | "reject";
  /** Optional free text the approver gave. */
  note?: string;
}

export type LedgerEntry = FindingEntry | ResponseEntry | ResolutionEntry | ApprovalEntry;
/** An entry as a caller proposes it: `seq` and `at` are assigned on append. */
export type NewEntry<E extends LedgerEntry = LedgerEntry> = E extends LedgerEntry ? Omit<E, "seq" | "at"> & { at?: string } : never;

export type FindingStatus = "open" | ResolutionLabel;

export interface FindingState {
  finding: FindingEntry;
  status: FindingStatus;
  responses: ResponseEntry[];
  resolutions: ResolutionEntry[];
}

export interface LedgerState {
  entries: LedgerEntry[];
  findings: Map<string, FindingState>;
  approvals: ApprovalEntry[];
  /** Rule violations found while replaying (a valid ledger has none). */
  violations: string[];
}

export interface AppendOptions {
  /** Identities that authored the bundle; none of them may resolve a finding. */
  authors?: readonly string[];
  /** Roots for verifying resolution evidence against the revised content. Required for resolutions. */
  roots?: EvidenceRoots;
  now?: () => Date;
}

function ruleError(message: string, detail?: unknown): PaperCoreError {
  return new PaperCoreError("LEDGER_RULE", message, detail);
}

/** Check one entry against the state before it; returns violations (empty when valid). */
function violationsOf(entry: LedgerEntry, state: LedgerState, authors: readonly string[]): string[] {
  const out: string[] = [];
  const expected = state.entries.length + 1;
  if (entry.seq !== expected) out.push(`seq ${entry.seq}: expected ${expected}`);
  if (typeof entry.by !== "string" || entry.by.trim() === "") out.push(`seq ${entry.seq}: by is required`);
  switch (entry.type) {
    case "finding":
      if (typeof entry.id !== "string" || entry.id === "") out.push(`seq ${entry.seq}: finding id is required`);
      else if (state.findings.has(entry.id)) out.push(`seq ${entry.seq}: finding ${entry.id} already exists`);
      if (!FINDING_SOURCES.includes(entry.source)) out.push(`seq ${entry.seq}: unknown source ${String(entry.source)}`);
      if (!SEVERITIES.includes(entry.severity)) out.push(`seq ${entry.seq}: unknown severity ${String(entry.severity)}`);
      if (typeof entry.text !== "string" || entry.text.trim() === "") out.push(`seq ${entry.seq}: finding text is required`);
      break;
    case "response":
      if (!state.findings.has(entry.finding)) out.push(`seq ${entry.seq}: response to unknown finding ${entry.finding}`);
      if (!Array.isArray(entry.changes)) out.push(`seq ${entry.seq}: changes must be an array`);
      break;
    case "resolution": {
      const target = state.findings.get(entry.finding);
      if (target === undefined) {
        out.push(`seq ${entry.seq}: resolution of unknown finding ${entry.finding}`);
        break;
      }
      if (!RESOLUTION_LABELS.includes(entry.label)) out.push(`seq ${entry.seq}: unknown label ${String(entry.label)}`);
      const forbidden = new Set([target.finding.by, ...target.responses.map((response) => response.by), ...authors]);
      if (forbidden.has(entry.by)) out.push(`seq ${entry.seq}: ${entry.by} authored the finding, a response or the bundle and may not resolve ${entry.finding}`);
      if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) out.push(`seq ${entry.seq}: a resolution needs evidence in the revised content`);
      break;
    }
    case "approval":
      if (typeof entry.gate !== "string" || entry.gate === "") out.push(`seq ${entry.seq}: approval gate is required`);
      if (typeof entry.subject_hash !== "string" || entry.subject_hash === "") out.push(`seq ${entry.seq}: approval subject_hash is required`);
      if (entry.decision !== "approve" && entry.decision !== "reject") out.push(`seq ${entry.seq}: decision must be approve or reject`);
      break;
    default:
      out.push(`seq ${(entry as { seq: number }).seq}: unknown entry type ${String((entry as { type: unknown }).type)}`);
  }
  return out;
}

function apply(entry: LedgerEntry, state: LedgerState): void {
  state.entries.push(entry);
  switch (entry.type) {
    case "finding":
      if (!state.findings.has(entry.id)) state.findings.set(entry.id, { finding: entry, status: "open", responses: [], resolutions: [] });
      break;
    case "response":
      state.findings.get(entry.finding)?.responses.push(entry);
      break;
    case "resolution": {
      const target = state.findings.get(entry.finding);
      if (target !== undefined) {
        target.resolutions.push(entry);
        target.status = entry.label;
      }
      break;
    }
    case "approval":
      state.approvals.push(entry);
      break;
  }
}

/**
 * Replay entries in order into a state. Violations are collected, not
 * thrown, so a tampered ledger can be reported in full. `authors` extends
 * the non-author rule as on append. (Resolution evidence is checked at
 * write time against the then-current content and is not re-verified here,
 * because later revisions legitimately move it.)
 */
export function replayLedger(entries: readonly LedgerEntry[], authors: readonly string[] = []): LedgerState {
  const state: LedgerState = { entries: [], findings: new Map(), approvals: [], violations: [] };
  for (const entry of entries) {
    state.violations.push(...violationsOf(entry, state, authors));
    apply(entry, state);
  }
  return state;
}

/** Findings that block the next stage: critical and not resolved. */
export function blockingFindings(state: LedgerState): FindingState[] {
  return [...state.findings.values()].filter((item) => item.finding.severity === "critical" && item.status !== "resolved");
}

/** The latest approval decision for `gate`, and whether it still covers `subjectHash`. */
export function approvalFor(state: LedgerState, gate: string, subjectHash: string): { entry?: ApprovalEntry; valid: boolean } {
  const entry = [...state.approvals].reverse().find((item) => item.gate === gate);
  return { ...(entry !== undefined && { entry }), valid: entry !== undefined && entry.decision === "approve" && entry.subject_hash === subjectHash };
}

/** A ledger file. Every append re-reads and replays the file first, so concurrent writers cannot skip a rule. */
export class Ledger {
  constructor(readonly path: string) {}

  entries(): LedgerEntry[] {
    return readJsonl<LedgerEntry>(this.path);
  }

  state(authors: readonly string[] = []): LedgerState {
    return replayLedger(this.entries(), authors);
  }

  /** Validate and append one entry; returns it with `seq` and `at`. Throws LEDGER_RULE on any violation. */
  append<E extends LedgerEntry>(proposed: NewEntry<E>, options: AppendOptions = {}): E {
    const authors = options.authors ?? [];
    const state = this.state();
    if (state.violations.length > 0) throw ruleError(`the ledger at ${this.path} does not replay cleanly: ${state.violations.join("; ")}`, state.violations);
    const entry = { ...proposed, seq: state.entries.length + 1, at: proposed.at ?? (options.now?.() ?? new Date()).toISOString() } as unknown as E;
    const violations = violationsOf(entry, state, authors);
    if (entry.type === "resolution" && violations.length === 0) {
      if (options.roots === undefined) violations.push("resolution evidence cannot be verified without roots");
      else {
        const check = evidenceCheck(entry.evidence, options.roots);
        if (check.verdict !== "verified") violations.push(`resolution evidence does not verify against the revised content: ${check.items.filter((item) => !item.ok).map((item) => `${item.ref} (${item.reason})`).join("; ")}`);
      }
    }
    if (violations.length > 0) throw ruleError(violations.join("; "), violations);
    appendJsonl(this.path, entry);
    return entry;
  }

  /** The next free finding id with this prefix (`F` → F1, F2, …). */
  nextFindingId(prefix = "F"): string {
    let max = 0;
    for (const entry of this.entries()) {
      if (entry.type !== "finding" || !entry.id.startsWith(prefix)) continue;
      const n = Number(entry.id.slice(prefix.length));
      if (Number.isInteger(n) && n > max) max = n;
    }
    return `${prefix}${max + 1}`;
  }
}
