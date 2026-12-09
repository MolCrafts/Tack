/**
 * `@molcrafts/paper-core` — shared, DSH-free library for the paper plugins
 * (spec `docs/specs/paper-plugins.md` §3). All functions are synchronous
 * Node code over plain files; nothing here talks to a model or a host.
 *
 * Ingest (§3.1)
 *   paperIngest(pdf, outDir, options?) → {dir, paper, blocks, unchanged}
 *     writes `paper.json` + `blocks.jsonl`; ids `p<page>.<n>` / `s<page>.<n>`
 *     are stable per (sha256, extractor); extractor chain PyMuPDF (via
 *     `$PAPER_CORE_PYTHON` or `uv run --with pymupdf`) → `pdftotext -layout`,
 *     else EXTRACTOR_UNAVAILABLE.
 *   loadPaper(dir), blockIndex(blocks), classifyBlocks(raw, …), selectExtractor(…)
 *
 * Claims (§3.2)
 *   validateClaims(doc, blocks, paperSha256?) → {ok, problems[]}
 *   paperClaims(paperDir, draft, {published?, out?}) → validates, writes claims.json
 *   checkIdReuse(published, next), dependencyClosure(doc, ids)
 *
 * Evidence (§3.3)
 *   evidenceCheck(evidence[], {blocks|paperDir, fileRoot}) → {verdict: verified|unverifiable, items[]}
 *   parseRef(ref), quoteHits(text, quote), normalizeForMatch(text), resolveInside(root, path)
 *
 * Ledger (§3.4, §7.2)
 *   new Ledger(path).append(entry, {authors, roots}) — seq/at assigned, rules enforced
 *   replayLedger(entries, authors?) → {findings, approvals, violations}
 *   blockingFindings(state), approvalFor(state, gate, subjectHash)
 *   new TrustedLedger(mirrorPath, privateDir, ledgerId): the plugin-held ledger —
 *     registry (hash-chained) in the plugin's private dir is authoritative, the
 *     bundle file is a mirror; state() reports any mirror tampering as violations;
 *     append() refuses approvals and refuses while integrity fails;
 *     appendApproval() is for human-gate code only; restoreMirror();
 *     trustedApproval(state, gate, hash) is never valid with violations.
 *     Plugins should use TrustedLedger rather than Ledger for anything an agent can reach.
 *
 * Residual experience (§3.5)
 *   new ResidualStore(privateDir): propose / decide (human, hash-bound) / retire / retrieve
 *   residualSubjectHash(content), renderResiduals(entries)
 *
 * Knowledge contract (§3.6)
 *   knowledgeContract("reproduce" | "taskforge") → markdown (no backend names)
 *   checkFrontmatter(md) (C5), assetRecord(…), FRONTMATTER_KEYS, KNOWLEDGE_CLASSES
 *
 * Hashing (§6.3, shared by both plugins)
 *   hashTree(root, selectors, {exclude}) → {hash: "sha256:…", files[]}; selectors are
 *   files or `dir/**`; symlinks and hard links are rejected (LINK_REJECTED).
 *   listTree(…), canonicalJson(v), contentHash(v), sha256Hex, sha256File, uuidv7
 *
 * Errors: PaperCoreError with a stable `code` (see errors.ts).
 */
export { errorMessage, PaperCoreError, type PaperCoreErrorCode } from "./errors.js";
export {
  appendJsonl,
  canonicalJson,
  contentHash,
  normalizeForMatch,
  quoteHits,
  readJsonl,
  sha256File,
  sha256Hex,
  uuidv7,
  writeFileAtomic,
  writeJson,
} from "./util.js";
export { hashTree, listTree, type HashedFile, type TreeHash, type TreeHashOptions } from "./hash.js";
export {
  type Extractor,
  type ExtractorChoice,
  type ExtractorOptions,
  pdftotextExtractor,
  pymupdfExtractor,
  type RawBlock,
  type RawDocument,
  type RawPage,
  selectExtractor,
} from "./extractors/index.js";
export {
  type Block,
  type BlockKind,
  blockIndex,
  classifyBlocks,
  type IngestOptions,
  type IngestResult,
  loadPaper,
  mergeDocument,
  mergeLines,
  paperIngest,
  type PaperMeta,
} from "./ingest.js";
export {
  type Evidence,
  evidenceCheck,
  type EvidenceCheckOptions,
  type EvidenceCheckResult,
  type EvidenceItemResult,
  type EvidenceRoots,
  parseRef,
  type ParsedRef,
  resolveInside,
} from "./evidence.js";
export {
  type Anchor,
  assertValidClaims,
  checkIdReuse,
  type Claim,
  CLAIM_KINDS,
  type ClaimKind,
  type ClaimProblem,
  type ClaimsDoc,
  type ClaimsValidation,
  dependencyClosure,
  paperClaims,
  type PaperClaimsOptions,
  type SoftwareRequirement,
  validateClaims,
} from "./claims.js";
export {
  type AppendOptions,
  type ApprovalEntry,
  approvalFor,
  blockingFindings,
  FINDING_SOURCES,
  type FindingEntry,
  type FindingSource,
  type FindingState,
  type FindingStatus,
  Ledger,
  type LedgerEntry,
  type LedgerState,
  type NewEntry,
  replayLedger,
  RESOLUTION_LABELS,
  type ResolutionEntry,
  type ResolutionLabel,
  type ResponseEntry,
  SEVERITIES,
  type Severity,
} from "./ledger.js";
export { type LedgerIntegrity, TrustedLedger, trustedApproval } from "./trusted-ledger.js";
export {
  type HumanDecision,
  type ResidualContent,
  type ResidualEntry,
  type ResidualStatus,
  ResidualStore,
  renderResiduals,
  residualSubjectHash,
} from "./residual.js";
export {
  assetRecord,
  checkFrontmatter,
  type ContractKind,
  FRONTMATTER_KEYS,
  type FrontmatterCheck,
  KNOWLEDGE_CLASSES,
  type KnowledgeClass,
  knowledgeContract,
} from "./knowledge.js";
