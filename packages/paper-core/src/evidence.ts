/**
 * The evidence contract (§3.3). An evidence item is
 * `{"ref": "block:p7.3" | "file:<path relative to the bundle root>#L120-L131", "quote": "..."}`
 * with a 20–300 character quote. `evidenceCheck` verifies every item by
 * code; a single miss makes the whole judgement `unverifiable` (C3).
 *
 * Matching: NFKC, case folding and whitespace collapsing on both sides, then
 * an exact substring test. Numbers are compared exactly — `0.22` never
 * matches `0.220`.
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type Block, blockIndex, loadPaper } from "./ingest.js";
import { quoteHits } from "./util.js";

export interface Evidence {
  ref: string;
  quote: string;
}

export type ParsedRef =
  | { kind: "block"; block: string }
  | { kind: "file"; path: string; from?: number; to?: number };

export interface EvidenceRoots {
  /** The paper's blocks (or the `paper/` directory to load them from) for `block:` refs. */
  blocks?: readonly Block[] | ReadonlyMap<string, Block>;
  paperDir?: string;
  /** The bundle root that `file:` refs are relative to. */
  fileRoot?: string;
}

export interface EvidenceCheckOptions {
  /** Quote length bounds in characters (default 20 and 300). */
  minQuote?: number;
  maxQuote?: number;
}

export interface EvidenceItemResult {
  ref: string;
  ok: boolean;
  reason?: string;
}

export interface EvidenceCheckResult {
  verdict: "verified" | "unverifiable";
  items: EvidenceItemResult[];
}

const BLOCK_ID = /^[ps]\d+\.\d+$/u;

/** Parse an evidence ref; `undefined` when it is malformed. */
export function parseRef(ref: string): ParsedRef | undefined {
  if (typeof ref !== "string") return undefined;
  if (ref.startsWith("block:")) {
    const block = ref.slice(6);
    return BLOCK_ID.test(block) ? { kind: "block", block } : undefined;
  }
  if (ref.startsWith("file:")) {
    const body = ref.slice(5);
    const hash = body.lastIndexOf("#");
    const path = hash < 0 ? body : body.slice(0, hash);
    if (path === "") return undefined;
    if (hash < 0) return { kind: "file", path };
    const range = /^L(\d+)(?:-L(\d+))?$/u.exec(body.slice(hash + 1));
    if (range === null) return undefined;
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    return { kind: "file", path, from, to };
  }
  return undefined;
}

function blockMap(roots: EvidenceRoots): ReadonlyMap<string, Block> | undefined {
  if (roots.blocks !== undefined) return roots.blocks instanceof Map ? roots.blocks : blockIndex(roots.blocks as readonly Block[]);
  if (roots.paperDir !== undefined && existsSync(join(roots.paperDir, "paper.json"))) return blockIndex(loadPaper(roots.paperDir).blocks);
  return undefined;
}

/** Resolve a `file:` path inside `root`, refusing absolute paths, escapes and symlinks out of the root. */
export function resolveInside(root: string, path: string): string | undefined {
  if (isAbsolute(path)) return undefined;
  const absolute = resolve(root, path);
  const rel = relative(resolve(root), absolute);
  if (rel.startsWith("..") || isAbsolute(rel)) return undefined;
  if (!existsSync(absolute)) return absolute;
  const real = realpathSync(absolute);
  const realRel = relative(realpathSync(resolve(root)), real);
  return realRel.startsWith("..") || isAbsolute(realRel) ? undefined : absolute;
}

function checkOne(item: Evidence, blocks: ReadonlyMap<string, Block> | undefined, roots: EvidenceRoots, options: Required<EvidenceCheckOptions>): EvidenceItemResult {
  const ref = typeof item?.ref === "string" ? item.ref : String(item?.ref);
  const fail = (reason: string): EvidenceItemResult => ({ ref, ok: false, reason });
  if (typeof item?.quote !== "string") return fail("quote is missing");
  const length = [...item.quote.trim()].length;
  if (length < options.minQuote || length > options.maxQuote) return fail(`quote must be ${options.minQuote}–${options.maxQuote} characters (has ${length})`);
  const parsed = parseRef(ref);
  if (parsed === undefined) return fail("ref must be block:<id> or file:<path>#L<a>-L<b>");
  if (parsed.kind === "block") {
    if (blocks === undefined) return fail("no paper blocks to check block refs against");
    const block = blocks.get(parsed.block);
    if (block === undefined) return fail(`block ${parsed.block} does not exist`);
    return quoteHits(block.text, item.quote) ? { ref, ok: true } : fail(`quote not found in block ${parsed.block}`);
  }
  if (roots.fileRoot === undefined) return fail("no bundle root to check file refs against");
  const absolute = resolveInside(roots.fileRoot, parsed.path);
  if (absolute === undefined) return fail(`${parsed.path} is outside the bundle root`);
  if (!existsSync(absolute) || !lstatSync(absolute).isFile()) return fail(`${parsed.path} does not exist`);
  const lines = readFileSync(absolute, "utf8").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const from = parsed.from ?? 1;
  const to = parsed.to ?? lines.length;
  if (from < 1 || to < from || to > lines.length) return fail(`line range L${from}-L${to} is not within ${parsed.path} (${lines.length} lines)`);
  return quoteHits(lines.slice(from - 1, to).join("\n"), item.quote) ? { ref, ok: true } : fail(`quote not found in ${parsed.path}#L${from}-L${to}`);
}

/** Check every evidence item; any miss (or no evidence at all) makes the verdict `unverifiable`. */
export function evidenceCheck(evidence: readonly Evidence[] | undefined, roots: EvidenceRoots, options: EvidenceCheckOptions = {}): EvidenceCheckResult {
  const bounds = { minQuote: options.minQuote ?? 20, maxQuote: options.maxQuote ?? 300 };
  const list = Array.isArray(evidence) ? evidence : [];
  if (list.length === 0) return { verdict: "unverifiable", items: [{ ref: "", ok: false, reason: "no evidence given" }] };
  const blocks = blockMap(roots);
  const items = list.map((item) => checkOne(item, blocks, roots, bounds));
  return { verdict: items.every((item) => item.ok) ? "verified" : "unverifiable", items };
}
