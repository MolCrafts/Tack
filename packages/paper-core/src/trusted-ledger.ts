/**
 * A plugin-held ledger (§3.4 hardened). The authoritative copy of every entry
 * lives in a registry inside the plugin's private directory (outside every
 * bundle and out of the agent's reach), chained by hash; the bundle's
 * `ledger.jsonl` is only a mirror for people and for export.
 *
 * - `entries()` / `state()` read the registry, never the mirror.
 * - `integrity()` compares the mirror with the registry: an entry added,
 *   removed, renumbered or edited in the mirror, or a broken chain, is a
 *   problem; `state()` reports problems as violations, so a gate that
 *   requires a clean replay fails closed.
 * - `append()` refuses while the integrity check fails, enforces the same
 *   rules as {@link Ledger}, registers the entry, and rewrites the mirror.
 * - Approvals cannot go through `append()`; only `appendApproval()` writes
 *   them, which a plugin calls from its human-gate path only.
 * - `approvalFor` on a state with violations is never valid (use
 *   {@link trustedApproval}).
 *
 * The reproduce plugin uses it the same way: `new TrustedLedger(<bundle>/ledger.jsonl,
 * <privateDir>, <bundle realpath>)`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { PaperCoreError } from "./errors.js";
import { evidenceCheck } from "./evidence.js";
import { type AppendOptions, type ApprovalEntry, approvalFor, type LedgerEntry, type LedgerState, type NewEntry, replayLedger } from "./ledger.js";
import { appendJsonl, canonicalJson, readJsonl, sha256Hex, writeFileAtomic } from "./util.js";

interface RegistryRow {
  ledger: string;
  seq: number;
  entry: LedgerEntry;
  /** sha256 of the entry's canonical JSON. */
  hash: string;
  /** sha256(previous chain + hash); "" before the first entry. */
  chain: string;
}

export interface LedgerIntegrity {
  ok: boolean;
  problems: string[];
}

function entryHash(entry: LedgerEntry): string {
  return sha256Hex(canonicalJson(entry));
}

export class TrustedLedger {
  readonly registryPath: string;

  /**
   * @param mirrorPath the bundle's ledger.jsonl (a mirror)
   * @param registryDir the plugin's private directory
   * @param ledgerId a stable id for this ledger, e.g. the bundle's real path
   */
  constructor(
    readonly mirrorPath: string,
    registryDir: string,
    readonly ledgerId: string,
  ) {
    this.registryPath = join(registryDir, "ledger-registry.jsonl");
  }

  private rows(): RegistryRow[] {
    return readJsonl<RegistryRow>(this.registryPath).filter((row) => row.ledger === this.ledgerId);
  }

  /** The registered (authoritative) entries, in order. */
  entries(): LedgerEntry[] {
    return this.rows().map((row) => row.entry);
  }

  integrity(): LedgerIntegrity {
    const problems: string[] = [];
    let chain = "";
    const rows = this.rows();
    rows.forEach((row, index) => {
      if (row.seq !== index + 1 || row.entry.seq !== index + 1) problems.push(`registry entry ${index + 1} is out of sequence`);
      if (entryHash(row.entry) !== row.hash) problems.push(`registry entry ${row.seq} does not match its hash`);
      chain = sha256Hex(chain + row.hash);
      if (chain !== row.chain) problems.push(`registry chain breaks at entry ${row.seq}`);
    });
    let mirror: LedgerEntry[] = [];
    try {
      mirror = readJsonl<LedgerEntry>(this.mirrorPath);
    } catch (error) {
      problems.push(`the ledger mirror is unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!existsSync(this.mirrorPath) && rows.length > 0) problems.push("the ledger mirror is missing registered entries");
    const n = Math.max(mirror.length, rows.length);
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      const copy = mirror[i];
      if (row === undefined) problems.push(`ledger entry ${i + 1} in the mirror was not written by the plugin`);
      else if (copy === undefined) problems.push(`registered ledger entry ${row.seq} is missing from the mirror`);
      else if (entryHash(copy) !== row.hash) problems.push(`ledger entry ${row.seq} in the mirror differs from the registered entry`);
    }
    return { ok: problems.length === 0, problems };
  }

  /** Replay of the registered entries; integrity problems are violations (fail closed). */
  state(authors: readonly string[] = []): LedgerState {
    const state = replayLedger(this.entries(), authors);
    const integrity = this.integrity();
    state.violations.push(...integrity.problems.map((problem) => `integrity: ${problem}`));
    return state;
  }

  private register(proposed: NewEntry, options: AppendOptions, allowApproval: boolean): LedgerEntry {
    if (proposed.type === "approval" && !allowApproval) throw new PaperCoreError("LEDGER_RULE", "approvals are recorded only through the human-gate path (appendApproval)");
    const integrity = this.integrity();
    if (!integrity.ok) throw new PaperCoreError("LEDGER_RULE", `the ledger fails its integrity check; nothing is appended: ${integrity.problems.join("; ")}`, integrity.problems);
    const rows = this.rows();
    const entries = rows.map((row) => row.entry);
    const state = replayLedger(entries, options.authors ?? []);
    if (state.violations.length > 0) throw new PaperCoreError("LEDGER_RULE", `the registered ledger does not replay cleanly: ${state.violations.join("; ")}`);
    const entry = { ...proposed, seq: entries.length + 1, at: proposed.at ?? (options.now?.() ?? new Date()).toISOString() } as LedgerEntry;
    const check = replayLedger([...entries, entry], options.authors ?? []);
    const violations = [...check.violations];
    if (entry.type === "resolution" && violations.length === 0) {
      if (options.roots === undefined) violations.push("resolution evidence cannot be verified without roots");
      else {
        const result = evidenceCheck(entry.evidence, options.roots);
        if (result.verdict !== "verified") violations.push(`resolution evidence does not verify against the revised content: ${result.items.filter((item) => !item.ok).map((item) => `${item.ref} (${item.reason})`).join("; ")}`);
      }
    }
    if (violations.length > 0) throw new PaperCoreError("LEDGER_RULE", violations.join("; "), violations);
    const hash = entryHash(entry);
    const chain = sha256Hex((rows.at(-1)?.chain ?? "") + hash);
    appendJsonl(this.registryPath, { ledger: this.ledgerId, seq: entry.seq, entry, hash, chain } satisfies RegistryRow);
    this.restoreMirror();
    return entry;
  }

  /** Append a finding, response or resolution (rules as {@link Ledger.append}). */
  append<E extends LedgerEntry>(proposed: NewEntry<E>, options: AppendOptions = {}): E {
    return this.register(proposed as NewEntry, options, false) as E;
  }

  /** Record a person's decision; call only from a human-gate path with a host-supplied identity. */
  appendApproval(approval: Omit<ApprovalEntry, "seq" | "at" | "type"> & { at?: string }, options: AppendOptions = {}): ApprovalEntry {
    return this.register({ ...approval, type: "approval" } as NewEntry, options, true) as ApprovalEntry;
  }

  /** Rewrite the mirror from the registry (after a person confirms a tampered mirror should be replaced). */
  restoreMirror(): void {
    const entries = this.entries();
    writeFileAtomic(this.mirrorPath, entries.map((entry) => JSON.stringify(entry)).join("\n") + (entries.length > 0 ? "\n" : ""));
  }

  /** The next free finding id with this prefix, from registered entries. */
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

/** {@link approvalFor}, but never valid on a state with violations (fail closed). */
export function trustedApproval(state: LedgerState, gate: string, subjectHash: string): { entry?: ApprovalEntry; valid: boolean } {
  const result = approvalFor(state, gate, subjectHash);
  return state.violations.length > 0 ? { ...(result.entry !== undefined && { entry: result.entry }), valid: false } : result;
}
