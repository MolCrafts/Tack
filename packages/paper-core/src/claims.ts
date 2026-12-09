/**
 * The claim inventory (§3.2): drafted by a model, validated here by code.
 *
 * Rules: claim ids are `C<digits>` and unique; every claim has at least one
 * anchor and every anchor's quote hits its block (§3.3 matching, no length
 * bounds for anchors); `depends_on` names existing claims and is acyclic;
 * `requires.software` versions are either both-null (version, anchor) or
 * carry an anchor whose quote hits and contains the version exactly as
 * written — so a version can be neither guessed nor padded (`2022` stays
 * `2022`). Published ids are never reused for a different statement.
 */
import { join } from "node:path";
import { PaperCoreError } from "./errors.js";
import { type Block, blockIndex, loadPaper } from "./ingest.js";
import { normalizeForMatch, quoteHits, writeJson } from "./util.js";

export type ClaimKind = "figure" | "table" | "value" | "trend" | "conclusion";
export const CLAIM_KINDS: readonly ClaimKind[] = ["figure", "table", "value", "trend", "conclusion"];

export interface Anchor {
  block: string;
  quote: string;
}

export interface SoftwareRequirement {
  name: string;
  /** As precise as the paper states it, or null when the paper names no version. */
  version: string | null;
  anchor: Anchor | null;
}

export interface Claim {
  id: string;
  kind: ClaimKind;
  statement: string;
  anchors: Anchor[];
  depends_on?: string[];
  requires?: {
    /** §4.3 capability vocabulary (`gromacs`, `mpi`, ...). */
    capabilities?: string[];
    data?: string[];
    software?: SoftwareRequirement[];
  };
}

export interface ClaimsDoc {
  paper_sha256: string;
  claims: Claim[];
}

export interface ClaimProblem {
  claim?: string;
  path: string;
  message: string;
}

export interface ClaimsValidation {
  ok: boolean;
  problems: ClaimProblem[];
}

const CLAIM_ID = /^C\d+$/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cycles(claims: readonly Claim[]): string[][] {
  const graph = new Map(claims.map((claim) => [claim.id, claim.depends_on ?? []]));
  const state = new Map<string, 1 | 2>();
  const found: string[][] = [];
  const stack: string[] = [];
  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    for (const next of graph.get(id) ?? []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 1) found.push([...stack.slice(stack.indexOf(next)), next]);
      else if (state.get(next) === undefined) visit(next);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of graph.keys()) if (state.get(id) === undefined) visit(id);
  return found;
}

/**
 * Validate a claims document against the paper's blocks. `paperSha256`, when
 * given, must equal the document's `paper_sha256`.
 */
export function validateClaims(doc: unknown, blocks: readonly Block[] | ReadonlyMap<string, Block>, paperSha256?: string): ClaimsValidation {
  const problems: ClaimProblem[] = [];
  const index = blocks instanceof Map ? blocks : blockIndex(blocks as readonly Block[]);
  if (!isObject(doc)) return { ok: false, problems: [{ path: "", message: "claims must be a JSON object" }] };
  if (typeof doc.paper_sha256 !== "string" || doc.paper_sha256 === "") problems.push({ path: "paper_sha256", message: "paper_sha256 is required" });
  else if (paperSha256 !== undefined && doc.paper_sha256 !== paperSha256) problems.push({ path: "paper_sha256", message: `paper_sha256 does not match the ingested paper (${paperSha256})` });
  if (!Array.isArray(doc.claims)) return { ok: false, problems: [...problems, { path: "claims", message: "claims must be an array" }] };
  const seen = new Set<string>();
  const claims = doc.claims as Claim[];
  claims.forEach((claim, i) => {
    const at = `claims[${i}]`;
    if (!isObject(claim)) {
      problems.push({ path: at, message: "claim must be an object" });
      return;
    }
    const id = typeof claim.id === "string" ? claim.id : undefined;
    const bad = (path: string, message: string) => problems.push({ ...(id !== undefined && { claim: id }), path: `${at}.${path}`, message });
    if (id === undefined || !CLAIM_ID.test(id)) bad("id", "id must look like C01");
    else if (seen.has(id)) bad("id", `duplicate id ${id}`);
    else seen.add(id);
    if (!CLAIM_KINDS.includes(claim.kind)) bad("kind", `kind must be one of ${CLAIM_KINDS.join(", ")}`);
    if (typeof claim.statement !== "string" || claim.statement.trim() === "") bad("statement", "statement is required");
    if (!Array.isArray(claim.anchors) || claim.anchors.length === 0) bad("anchors", "at least one anchor is required");
    else {
      claim.anchors.forEach((anchor, j) => {
        const block = isObject(anchor) && typeof anchor.block === "string" ? index.get(anchor.block) : undefined;
        if (block === undefined) bad(`anchors[${j}]`, `block ${isObject(anchor) ? String(anchor.block) : "?"} does not exist`);
        else if (typeof anchor.quote !== "string" || !quoteHits(block.text, anchor.quote)) bad(`anchors[${j}].quote`, `quote not found in block ${block.id}`);
      });
    }
    if (claim.depends_on !== undefined && !Array.isArray(claim.depends_on)) bad("depends_on", "depends_on must be an array");
    const software = claim.requires?.software;
    if (software !== undefined) {
      if (!Array.isArray(software)) bad("requires.software", "software must be an array");
      else
        software.forEach((item, j) => {
          const path = `requires.software[${j}]`;
          if (!isObject(item) || typeof item.name !== "string" || item.name === "") {
            bad(path, "software entries need a name");
            return;
          }
          if (item.version === null || item.version === undefined) {
            if (item.anchor !== null && item.anchor !== undefined) bad(`${path}.anchor`, "an unversioned entry must have anchor null");
            return;
          }
          if (typeof item.version !== "string" || item.version.trim() === "") {
            bad(`${path}.version`, "version must be a string or null");
            return;
          }
          const anchor = item.anchor;
          const block = isObject(anchor) && typeof anchor.block === "string" ? index.get(anchor.block) : undefined;
          if (block === undefined) bad(`${path}.anchor`, "a stated version needs an anchor to an existing block");
          else if (typeof anchor!.quote !== "string" || !quoteHits(block.text, anchor!.quote)) bad(`${path}.anchor.quote`, `quote not found in block ${block.id}`);
          else if (!quoteHits(anchor!.quote, item.version)) {
            bad(`${path}.version`, `version ${item.version} does not appear in its anchor quote; record the version exactly as the paper states it`);
          }
        });
    }
  });
  claims.forEach((claim, i) => {
    for (const dep of Array.isArray(claim?.depends_on) ? claim.depends_on : []) {
      if (!seen.has(dep)) problems.push({ claim: claim.id, path: `claims[${i}].depends_on`, message: `depends on unknown claim ${dep}` });
    }
  });
  for (const cycle of cycles(claims.filter((claim) => isObject(claim) && typeof claim.id === "string"))) {
    problems.push({ claim: cycle[0], path: "depends_on", message: `dependency cycle ${cycle.join(" -> ")}` });
  }
  return { ok: problems.length === 0, problems };
}

/**
 * Published ids are never reused: every id of `published` that also appears
 * in `next` must keep its statement. (Withdrawn ids may simply be absent.)
 */
export function checkIdReuse(published: ClaimsDoc, next: ClaimsDoc): ClaimProblem[] {
  const before = new Map(published.claims.map((claim) => [claim.id, claim.statement]));
  return next.claims.flatMap((claim) => {
    const old = before.get(claim.id);
    return old !== undefined && normalizeForMatch(old) !== normalizeForMatch(claim.statement)
      ? [{ claim: claim.id, path: "id", message: `${claim.id} was published with another statement; give the new claim a new id` }]
      : [];
  });
}

/** The closure of `ids` under depends_on (ids first, then dependencies, no duplicates). */
export function dependencyClosure(doc: ClaimsDoc, ids: readonly string[]): string[] {
  const byId = new Map(doc.claims.map((claim) => [claim.id, claim]));
  const out: string[] = [];
  const visit = (id: string) => {
    if (out.includes(id)) return;
    out.push(id);
    for (const dep of byId.get(id)?.depends_on ?? []) visit(dep);
  };
  ids.forEach(visit);
  return out;
}

export interface PaperClaimsOptions {
  /** A previously published claims document whose ids must not be reused. */
  published?: ClaimsDoc;
  /** Where to write claims.json (default: `<paperDir>/../claims.json`). */
  out?: string;
}

/**
 * `paper_claims(paper/, draft)`: validate a drafted claims document against
 * the ingested paper and, when valid, write `claims.json`. Throws nothing on
 * a bad draft — the problems come back for the drafter to fix.
 */
export function paperClaims(paperDir: string, draft: unknown, options: PaperClaimsOptions = {}): ClaimsValidation & { path?: string } {
  const { paper, blocks } = loadPaper(paperDir);
  const result = validateClaims(draft, blocks, paper.sha256);
  if (result.ok && options.published !== undefined) result.problems.push(...checkIdReuse(options.published, draft as ClaimsDoc));
  if (result.problems.length > 0) return { ok: false, problems: result.problems };
  const path = options.out ?? join(paperDir, "..", "claims.json");
  writeJson(path, draft);
  return { ok: true, problems: [], path };
}

export function assertValidClaims(doc: unknown, blocks: readonly Block[], paperSha256?: string): ClaimsDoc {
  const result = validateClaims(doc, blocks, paperSha256);
  if (!result.ok) throw new PaperCoreError("INVALID_INPUT", `invalid claims: ${result.problems.map((p) => `${p.path}: ${p.message}`).join("; ")}`, result.problems);
  return doc as ClaimsDoc;
}
