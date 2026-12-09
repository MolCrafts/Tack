/**
 * paper-core (§3): block ids, claim validation, the evidence contract, the
 * ledger rules, residual experience, the knowledge contract, and hashing.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalFor,
  blockingFindings,
  type Block,
  checkFrontmatter,
  checkIdReuse,
  classifyBlocks,
  contentHash,
  dependencyClosure,
  evidenceCheck,
  hashTree,
  knowledgeContract,
  Ledger,
  loadPaper,
  mergeLines,
  paperClaims,
  paperIngest,
  PaperCoreError,
  quoteHits,
  replayLedger,
  ResidualStore,
  residualSubjectHash,
  selectExtractor,
  TrustedLedger,
  trustedApproval,
  uuidv7,
  validateClaims,
} from "../../packages/paper-core/src/index.js";

const PILOT_PDF = "/mdata/lijichen/molcrafts/pilot-rexee/paper/2308.06938v2.pdf";
let work: string;

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "paper-core-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

const BLOCKS: Block[] = [
  { id: "p1.1", page: 1, kind: "paragraph", section: "", text: "The activation energy of 0.22 eV was obtained\nwith GROMACS 2022.5 and ensemble_md.", bbox: null },
  { id: "p2.1", page: 2, kind: "figure", section: "Results", text: "Figure 3: Free energy of anthracene (ΔG = −5.21 kcal/mol).", bbox: null, label: "Fig. 3" },
  { id: "s1.1", page: 40, kind: "si", section: "Supporting Information", text: "All simulations used GROMACS 2022 compiled with thread-MPI.", bbox: null },
];

describe("ingest", () => {
  it("classifies captions, headings, supplement pages and numbers ids per page", () => {
    const doc = {
      extractor: "test@1",
      title: null,
      pages: [
        { page: 1, blocks: [{ text: "Methods", bbox: null }, { text: "We ran ten replicas of each system for 5 ns.", bbox: null }, { text: "Figure 2: Replica layout.", bbox: null }] },
        { page: 2, blocks: [{ text: "Supporting Information", bbox: null }, { text: "Extra details here for the reader.", bbox: null }] },
      ],
    };
    const blocks = classifyBlocks(doc, 2);
    expect(blocks.map((block) => block.id)).toEqual(["p1.1", "p1.2", "p1.3", "s1.1", "s1.2"]);
    expect(blocks[1]!.kind).toBe("method");
    expect(blocks[1]!.section).toBe("Methods");
    expect(blocks[2]).toMatchObject({ kind: "figure", label: "Fig. 2" });
    expect(blocks[4]!.kind).toBe("si");
  });

  it("merges line blocks into paragraphs and keeps indented starts and captions apart", () => {
    const merged = mergeLines([
      { text: "First line of a paragraph that runs on", bbox: [72, 100, 540, 112] },
      { text: "and finishes here.", bbox: [72, 114, 300, 126] },
      { text: "A new paragraph starts indented and keeps", bbox: [90, 128, 540, 140] },
      { text: "going on the next line of the page", bbox: [72, 142, 540, 154] },
      { text: "Figure 1: A caption.", bbox: [72, 156, 300, 168] },
    ]);
    expect(merged.map((block) => block.text)).toEqual([
      "First line of a paragraph that runs on\nand finishes here.",
      "A new paragraph starts indented and keeps\ngoing on the next line of the page",
      "Figure 1: A caption.",
    ]);
  });

  it.skipIf(!existsSync(PILOT_PDF))("re-ingesting the pilot paper reproduces the same ids, and refuses to renumber", () => {
    const dir = join(work, "pilot", "paper");
    const first = paperIngest(PILOT_PDF, dir);
    expect(first.unchanged).toBe(false);
    expect(first.blocks.length).toBeGreaterThan(100);
    expect(first.blocks.every((block) => /^[ps]\d+\.\d+$/u.test(block.id))).toBe(true);
    expect(new Set(first.blocks.map((block) => block.id)).size).toBe(first.blocks.length);
    const second = paperIngest(PILOT_PDF, dir);
    expect(second.unchanged).toBe(true);
    const again = paperIngest(PILOT_PDF, join(work, "pilot2", "paper"));
    expect(again.blocks.map((block) => [block.id, block.text])).toEqual(first.blocks.map((block) => [block.id, block.text]));
    expect(existsSync(join(dir, "2308.06938v2.pdf"))).toBe(false);
    // A different extractor would renumber: refused unless overwrite.
    if (first.paper.extractor.startsWith("pymupdf") && selectExtractor("pdftotext") !== undefined) {
      expect(() => paperIngest(PILOT_PDF, dir, { extractor: "pdftotext" })).toThrow(/ID_UNSTABLE|would change/u);
    }
    expect(loadPaper(dir).paper.sha256).toBe(first.paper.sha256);
  });

  it("fails explicitly when no extractor is usable", () => {
    try {
      selectExtractor("auto", { python: ["/nonexistent/python"], pdftotext: "/nonexistent/pdftotext" });
      throw new Error("expected EXTRACTOR_UNAVAILABLE");
    } catch (error) {
      expect(error).toBeInstanceOf(PaperCoreError);
      expect((error as PaperCoreError).code).toBe("EXTRACTOR_UNAVAILABLE");
    }
  });
});

describe("evidence", () => {
  it("matches after NFKC, case and whitespace normalization, and numbers exactly", () => {
    expect(quoteHits("The activation energy of 0.22 eV", "ACTIVATION   energy of 0.22 eV")).toBe(true);
    expect(quoteHits("width ＝ 5 nm", "width = 5 nm")).toBe(true);
    expect(quoteHits("activation energy of 0.22 eV", "activation energy of 0.220 eV")).toBe(false);
    expect(quoteHits("activation energy of 0.22 eV", "activation energy of 0.2 eV")).toBe(false);
  });

  it("never lets a quote cut a number at either end", () => {
    expect(quoteHits("activation energy of 0.225 eV", "activation energy of 0.22")).toBe(false);
    expect(quoteHits("activation energy of 0.22 eV", "activation energy of 0.22")).toBe(true);
    expect(quoteHits("we used 123 replicas in total", "we used 12")).toBe(false);
    expect(quoteHits("we used 12 replicas in total", "we used 12")).toBe(true);
    expect(quoteHits("compiled with GROMACS 2022.5 and", "compiled with GROMACS 2022")).toBe(false);
    expect(quoteHits("compiled with GROMACS 2022. Then", "compiled with GROMACS 2022")).toBe(true);
    expect(quoteHits("a value of 10.22 eV was found", "22 eV was found")).toBe(false);
    expect(quoteHits("a value of 122 eV was found", "22 eV was found")).toBe(false);
    expect(quoteHits("ΔG = -5.21 kcal/mol here", "5.21 kcal/mol here")).toBe(false);
    expect(quoteHits("pH-7 buffer was used", "7 buffer was used")).toBe(true);
    // Scientific notation is one number: no mantissa without its exponent, no exponent without its mantissa.
    expect(quoteHits("the free energy is 1.23e-4 kcal", "the free energy is 1.23")).toBe(false);
    expect(quoteHits("the free energy is 1.23E+04 kcal", "the free energy is 1.23")).toBe(false);
    expect(quoteHits("we found dF = 2.5×10^-3 here", "dF = 2.5")).toBe(false);
    expect(quoteHits("we found dF = 2.5 × 10−3 here", "dF = 2.5")).toBe(false);
    expect(quoteHits("we found dF = 2.5×10⁻³ here", "dF = 2.5")).toBe(false);
    expect(quoteHits("we found dF = 2.5 x 10-3 here", "dF = 2.5")).toBe(false);
    expect(quoteHits("we found dF = 2.5·10⁵ here", "dF = 2.5")).toBe(false);
    expect(quoteHits("rate 3.1^2 units", "rate 3.1")).toBe(false);
    expect(quoteHits("the free energy is 1.23e-4 kcal", "4 kcal")).toBe(false);
    expect(quoteHits("the free energy is 1.23e\u22124 kcal", "the free energy is 1.23")).toBe(false);
    expect(quoteHits("the free energy is 1.23e-4 kcal", "the free energy is 1.23e-4")).toBe(true);
    expect(quoteHits("an energy of 1.23 eV was found", "an energy of 1.23")).toBe(true);
    expect(quoteHits("dF = 2.5 x 10 boxes", "dF = 2.5")).toBe(true);
    // A later whole-number occurrence still matches after a cut one.
    expect(quoteHits("0.225 then 0.22 eV", "0.22 eV")).toBe(true);
    // Claim versions follow the same rule.
    const blocks: Block[] = [{ id: "p1.1", page: 1, kind: "paragraph", section: "", text: "Simulations used GROMACS 2022.5 throughout.", bbox: null }];
    const doc = { paper_sha256: "x", claims: [{ id: "C01", kind: "value", statement: "s", anchors: [{ block: "p1.1", quote: "GROMACS 2022.5" }], requires: { software: [{ name: "gromacs", version: "2022", anchor: { block: "p1.1", quote: "GROMACS 2022.5" } }] } }] };
    expect(validateClaims(doc, blocks).problems.map((p) => p.message).join()).toMatch(/does not appear in its anchor quote/u);
  });

  it("verifies block and file refs and marks any miss unverifiable", () => {
    const root = join(work, "bundle");
    mkdirSync(join(root, "environment"), { recursive: true });
    writeFileSync(join(root, "environment", "gen.py"), "import numpy\n\nK = [1.0, 2.5, 4.0]  # force constants per state\nprint(K)\n");
    writeFileSync(join(work, "outside.txt"), "force constants per state outside");
    const ok = evidenceCheck(
      [
        { ref: "block:p1.1", quote: "activation energy of 0.22 eV was obtained with GROMACS" },
        { ref: "file:environment/gen.py#L3-L3", quote: "force constants per state" },
      ],
      { blocks: BLOCKS, fileRoot: root },
    );
    expect(ok.verdict).toBe("verified");
    const cases = [
      { ref: "block:p9.9", quote: "activation energy of 0.22 eV was obtained" },
      { ref: "block:p1.1", quote: "too short" },
      { ref: "block:p1.1", quote: "activation energy of 0.23 eV was obtained" },
      { ref: "file:environment/gen.py#L1-L2", quote: "force constants per state" },
      { ref: "file:environment/gen.py#L3-L9", quote: "force constants per state" },
      { ref: "file:../outside.txt", quote: "force constants per state" },
      { ref: "file:/etc/passwd#L1", quote: "root:x:0:0:root:/root:/bin/bash" },
      { ref: "url:https://example.org", quote: "activation energy of 0.22 eV" },
    ];
    for (const item of cases) {
      const result = evidenceCheck([{ ref: "block:p1.1", quote: "activation energy of 0.22 eV was obtained" }, item], { blocks: BLOCKS, fileRoot: root });
      expect(result.verdict, item.ref).toBe("unverifiable");
      expect(result.items[0]!.ok).toBe(true);
      expect(result.items[1]!.ok).toBe(false);
    }
    expect(evidenceCheck([], { blocks: BLOCKS }).verdict).toBe("unverifiable");
  });
});

describe("claims", () => {
  const good = {
    paper_sha256: "abc",
    claims: [
      {
        id: "C01",
        kind: "value",
        statement: "Activation energy is 0.22 eV",
        anchors: [{ block: "p1.1", quote: "activation energy of 0.22 eV" }],
        requires: {
          capabilities: ["gromacs"],
          software: [
            { name: "gromacs", version: "2022.5", anchor: { block: "p1.1", quote: "GROMACS 2022.5" } },
            { name: "ensemble-md", version: null, anchor: null },
          ],
        },
      },
      { id: "C02", kind: "figure", statement: "Fig. 3 free energy", anchors: [{ block: "p2.1", quote: "Figure 3" }], depends_on: ["C01"] },
    ],
  };

  it("accepts a valid inventory", () => {
    expect(validateClaims(good, BLOCKS, "abc")).toEqual({ ok: true, problems: [] });
    expect(dependencyClosure(good as never, ["C02"])).toEqual(["C02", "C01"]);
  });

  it("rejects missing anchors, missed quotes, unknown and cyclic dependencies, duplicate ids", () => {
    const bad = structuredClone(good) as typeof good & { claims: Record<string, unknown>[] };
    bad.claims.push({ id: "C01", kind: "value", statement: "dup", anchors: [] });
    bad.claims.push({ id: "C03", kind: "trend", statement: "x", anchors: [{ block: "p1.1", quote: "0.23 eV" }], depends_on: ["C04"] });
    bad.claims.push({ id: "C04", kind: "trend", statement: "y", anchors: [{ block: "p1.1", quote: "0.22 eV" }], depends_on: ["C03", "C99"] });
    const result = validateClaims(bad, BLOCKS, "abc");
    const messages = result.problems.map((problem) => problem.message).join("\n");
    expect(result.ok).toBe(false);
    expect(messages).toMatch(/duplicate id C01/u);
    expect(messages).toMatch(/at least one anchor/u);
    expect(messages).toMatch(/quote not found in block p1.1/u);
    expect(messages).toMatch(/unknown claim C99/u);
    expect(messages).toMatch(/dependency cycle/u);
    expect(validateClaims(good, BLOCKS, "other").ok).toBe(false);
  });

  it("records software versions exactly as written and never guessed", () => {
    const padded = structuredClone(good);
    padded.claims[0]!.requires!.software![0] = { name: "gromacs", version: "2022.5", anchor: { block: "s1.1", quote: "GROMACS 2022 compiled" } };
    expect(validateClaims(padded, BLOCKS).problems.map((p) => p.message).join()).toMatch(/does not appear in its anchor quote/u);
    const series = structuredClone(good);
    series.claims[0]!.requires!.software![0] = { name: "gromacs", version: "2022", anchor: { block: "s1.1", quote: "GROMACS 2022 compiled" } };
    expect(validateClaims(series, BLOCKS).ok).toBe(true);
    const guessed = structuredClone(good);
    guessed.claims[0]!.requires!.software![1] = { name: "ensemble-md", version: "0.10.0", anchor: null } as never;
    expect(validateClaims(guessed, BLOCKS).ok).toBe(false);
  });

  it("never reuses a published id for another statement, and writes claims.json when valid", () => {
    const changed = structuredClone(good);
    changed.claims[0]!.statement = "Something else entirely";
    expect(checkIdReuse(good as never, changed as never)).toHaveLength(1);
    const paperDir = join(work, "claims", "paper");
    mkdirSync(paperDir, { recursive: true });
    writeFileSync(join(paperDir, "paper.json"), JSON.stringify({ sha256: "abc" }));
    writeFileSync(join(paperDir, "blocks.jsonl"), BLOCKS.map((block) => JSON.stringify(block)).join("\n"));
    const result = paperClaims(paperDir, good);
    expect(result.ok).toBe(true);
    expect(JSON.parse(readFileSync(join(work, "claims", "claims.json"), "utf8")).claims).toHaveLength(2);
    expect(paperClaims(paperDir, changed, { published: good as never }).ok).toBe(false);
  });
});

describe("ledger", () => {
  const roots = () => ({ fileRoot: join(work, "bundle"), blocks: BLOCKS });

  it("assigns seq, enforces the non-author rule and verified resolution evidence, and replays", () => {
    const ledger = new Ledger(join(work, "ledger", "ledger.jsonl"));
    const finding = ledger.append({ type: "finding", id: "F1", source: "review", severity: "critical", criterion: "ground_truth_provenance", text: "truth is copied from the paper", evidence: [], by: "session:reviewer" });
    expect(finding.seq).toBe(1);
    ledger.append({ type: "response", finding: "F1", text: "use generator parameters", changes: ["file:environment/gen.py#L3-L3"], by: "session:author" });
    expect(() => ledger.append({ type: "response", finding: "F9", text: "x", changes: [], by: "session:author" })).toThrow(/unknown finding/u);
    const evidence = [{ ref: "file:environment/gen.py#L3-L3", quote: "force constants per state" }];
    expect(() => ledger.append({ type: "resolution", finding: "F1", label: "resolved", evidence, by: "session:author" }, { roots: roots() })).toThrow(/may not resolve/u);
    expect(() => ledger.append({ type: "resolution", finding: "F1", label: "resolved", evidence, by: "session:reviewer" }, { roots: roots() })).toThrow(/may not resolve/u);
    expect(() => ledger.append({ type: "resolution", finding: "F1", label: "resolved", evidence, by: "session:third" }, { roots: roots(), authors: ["session:third"] })).toThrow(/may not resolve/u);
    expect(() => ledger.append({ type: "resolution", finding: "F1", label: "resolved", evidence: [{ ref: "file:environment/gen.py#L1-L1", quote: "force constants per state" }], by: "session:checker" }, { roots: roots() })).toThrow(/does not verify/u);
    expect(blockingFindings(ledger.state())).toHaveLength(1);
    ledger.append({ type: "resolution", finding: "F1", label: "partial", evidence, by: "session:checker" }, { roots: roots() });
    expect(blockingFindings(ledger.state())).toHaveLength(1);
    ledger.append({ type: "resolution", finding: "F1", label: "resolved", evidence, by: "human:alice" }, { roots: roots() });
    const state = ledger.state();
    expect(state.violations).toEqual([]);
    expect(state.findings.get("F1")!.status).toBe("resolved");
    expect(blockingFindings(state)).toHaveLength(0);
    expect(ledger.entries().map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
  });

  it("binds approvals to the subject hash and reports tampering on replay", () => {
    const ledger = new Ledger(join(work, "ledger2", "ledger.jsonl"));
    ledger.append({ type: "approval", gate: "G5", subject_hash: "sha256:a", decision: "approve", by: "alice" });
    expect(approvalFor(ledger.state(), "G5", "sha256:a").valid).toBe(true);
    expect(approvalFor(ledger.state(), "G5", "sha256:b").valid).toBe(false);
    ledger.append({ type: "approval", gate: "G5", subject_hash: "sha256:a", decision: "reject", by: "bob" });
    expect(approvalFor(ledger.state(), "G5", "sha256:a").valid).toBe(false);
    const tampered = ledger.entries();
    tampered.push({ seq: 7, type: "resolution", finding: "F1", label: "resolved", evidence: [], at: "x", by: "y" });
    expect(replayLedger(tampered).violations.join()).toMatch(/expected 3/u);
  });
});

describe("trusted ledger", () => {
  it("keeps the authoritative entries outside the bundle and fails closed on any mirror tampering", () => {
    const dir = join(work, "trusted");
    const mirror = join(dir, "bundle", "ledger.jsonl");
    const ledger = new TrustedLedger(mirror, join(dir, "private"), "bundle-1");
    ledger.append({ type: "finding", id: "F1", source: "review", severity: "critical", text: "leak", evidence: [], by: "reviewer" });
    expect(() => ledger.append({ type: "approval", gate: "G-prop", subject_hash: "h", decision: "approve", by: "x" } as never)).toThrow(/human-gate path/u);
    ledger.appendApproval({ gate: "G-prop", subject_hash: "h", decision: "approve", by: "alice" });
    expect(trustedApproval(ledger.state(), "G-prop", "h").valid).toBe(true);
    expect(ledger.integrity().ok).toBe(true);
    const clean = readFileSync(mirror, "utf8");
    // An appended approval in the mirror is not an entry, and voids every approval.
    writeFileSync(mirror, `${clean}${JSON.stringify({ seq: 3, type: "approval", gate: "G5", subject_hash: "s", decision: "approve", by: "mallory", at: "t" })}\n`);
    expect(ledger.state().approvals).toHaveLength(1);
    expect(ledger.state().violations.join()).toMatch(/not written by the plugin/u);
    expect(trustedApproval(ledger.state(), "G-prop", "h").valid).toBe(false);
    expect(() => ledger.append({ type: "response", finding: "F1", text: "x", changes: [], by: "a" })).toThrow(/integrity/u);
    // Deleting or renumbering the critical finding does not hide it.
    writeFileSync(mirror, clean.split("\n").slice(1).join("\n"));
    expect(blockingFindings(ledger.state()).map((item) => item.finding.id)).toEqual(["F1"]);
    expect(ledger.state().violations.length).toBeGreaterThan(0);
    // Another ledger id in the same registry is independent.
    expect(new TrustedLedger(join(dir, "other.jsonl"), join(dir, "private"), "bundle-2").entries()).toEqual([]);
    ledger.restoreMirror();
    expect(readFileSync(mirror, "utf8")).toBe(clean);
    expect(ledger.integrity().ok).toBe(true);
  });
});

describe("residual experience", () => {
  it("creates proposed entries only, approves only with a hash-bound human decision, retrieves by role", () => {
    const store = new ResidualStore(join(work, "residual"));
    const content = {
      failure: "agent substituted a smaller system without saying so",
      diagnostic: "compare atom counts in the executor log with the spec",
      remedy: "print system size before running; stop when it differs from the spec",
      scope: { domain: "materials", roles: ["executor", "critic"] },
      evidence: [{ ref: "file:runs/1/log.txt#L3-L4", quote: "natoms = 512 (spec: 4096)" }],
    };
    const entry = store.propose(content, "distiller");
    expect(entry).toMatchObject({ id: "R001", status: "proposed" });
    expect(store.retrieve({ role: "executor" })).toEqual([]);
    expect(() => store.decide("R001", { decision: "approve", by: "alice", at: "t", subject_hash: "sha256:wrong" })).toThrow(/other content/u);
    store.decide("R001", { decision: "approve", by: "alice", at: "t", subject_hash: residualSubjectHash(content) });
    expect(store.retrieve({ role: "executor", domain: "materials" }).map((item) => item.id)).toEqual(["R001"]);
    expect(store.retrieve({ role: "planner" })).toEqual([]);
    store.retire("R001", "alice");
    expect(store.retrieve({ role: "executor" })).toEqual([]);
  });
});

describe("knowledge contract", () => {
  it("names no storage backend and keeps frontmatter generic", () => {
    for (const kind of ["reproduce", "taskforge"] as const) {
      const text = knowledgeContract(kind);
      expect(text).toContain("knowledges/<slug>.md");
      expect(text).toContain("asset.json");
      expect(text).not.toMatch(/molab|harness|tack/iu);
    }
    expect(checkFrontmatter("---\nclass: Report\nname: r\ncreated_by: a\ncreated_at: t\ntags: []\n---\nbody").ok).toBe(true);
    expect(checkFrontmatter("---\nclass: Report\nname: r\ngate: G5\n---\n").extra).toEqual(["gate"]);
    expect(uuidv7()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });
});

describe("hashing", () => {
  it("hashes sorted file contents, changes on any edit or rename, and rejects links", () => {
    const root = join(work, "tree");
    mkdirSync(join(root, "environment", "data"), { recursive: true });
    writeFileSync(join(root, "instruction.md"), "do it");
    writeFileSync(join(root, "environment", "data", "a.txt"), "1");
    const first = hashTree(root, ["instruction.md", "environment/**", "missing.md"]);
    expect(first.files.map((file) => file.path)).toEqual(["environment/data/a.txt", "instruction.md"]);
    expect(hashTree(root, ["environment/**", "instruction.md"]).hash).toBe(first.hash);
    writeFileSync(join(root, "environment", "data", "a.txt"), "2");
    expect(hashTree(root, ["instruction.md", "environment/**"]).hash).not.toBe(first.hash);
    symlinkSync(join(root, "instruction.md"), join(root, "environment", "link.md"));
    expect(() => hashTree(root, ["environment/**"])).toThrow(/link/u);
    rmSync(join(root, "environment", "link.md"));
    linkSync(join(root, "instruction.md"), join(root, "environment", "hard.md"));
    expect(() => hashTree(root, ["environment/**"])).toThrow(/link/u);
    expect(contentHash({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(contentHash({ a: [2, { c: 2, d: 1 }], b: 1 }));
  });
});
