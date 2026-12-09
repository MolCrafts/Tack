/**
 * `paper_ingest` (§3.1): a PDF becomes `paper/paper.json` and
 * `paper/blocks.jsonl`, one block per line, with ids `p<page>.<n>` for the
 * main text and `s<page>.<n>` for supplementary material. The PDF itself is
 * never copied: paper.json records its path and sha256.
 *
 * Stability: ids are a pure function of (PDF bytes, extractor). Re-ingesting
 * the same PDF into a directory that already holds it must reproduce the same
 * ids and texts; otherwise ingest fails with ID_UNSTABLE instead of silently
 * renumbering (pass `overwrite` to replace deliberately).
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PaperCoreError } from "./errors.js";
import { type ExtractorChoice, type ExtractorOptions, type RawBlock, type RawDocument, selectExtractor } from "./extractors/index.js";
import { readJsonl, sha256File, writeFileAtomic, writeJson } from "./util.js";

export type BlockKind = "paragraph" | "figure" | "table" | "equation" | "caption" | "method" | "si";

export interface Block {
  /** `p<page>.<n>` (main text) or `s<page>.<n>` (supplement, page counted from the supplement's first page). */
  id: string;
  /** 1-based page number in its PDF. */
  page: number;
  kind: BlockKind;
  /** Section path, e.g. `Methods > Simulation details`; empty before the first heading. */
  section: string;
  text: string;
  bbox: [number, number, number, number] | null;
  /** Figure/table label (e.g. `Fig. 3`, `Table 2`) for figure, table and caption blocks. */
  label?: string;
}

export interface PaperMeta {
  sha256: string;
  title: string | null;
  doi: string | null;
  pages: number;
  /** `pymupdf@x.y` or `pdftotext@x.y`. */
  extractor: string;
  ingested_at: string;
  /** Where the PDF was read from (never copied). */
  pdf_path: string;
  /** The supplement PDF, when one was ingested alongside. */
  supplement?: { pdf_path: string; sha256: string; pages: number };
}

export interface IngestOptions extends ExtractorOptions {
  extractor?: ExtractorChoice;
  /** A separate supplementary-material PDF; its blocks get `s` ids. */
  supplementPdf?: string;
  /**
   * The first page of supplementary material inside the main PDF (1-based).
   * Default: detected from a short "Supporting Information"/"Supplementary"
   * heading at the top of a page after page 1; `false` disables detection.
   */
  supplementStartPage?: number | false;
  /** Replace an existing ingest of the same PDF even when ids would change. */
  overwrite?: boolean;
  now?: () => Date;
}

export interface IngestResult {
  dir: string;
  paper: PaperMeta;
  blocks: Block[];
  /** True when an identical ingest was already present and was kept. */
  unchanged: boolean;
}

const CAPTION = /^(fig(?:ure)?s?\.?|table|scheme|chart|algorithm)\s*(S?\d+[a-z]?)\s*[:.|]/iu;
const SUPPLEMENT_HEADING = /^(supporting information|supplementary (information|material|materials|data)|electronic supplementary information)\b/iu;
const NAMED_HEADING = /^(abstract|introduction|background|theory|methods?|materials and methods|computational (methods|details)|simulation details|results( and discussion)?|discussion|conclusions?|summary|references|acknowledg(e)?ments?|appendix|data availability|author contributions)\s*$/iu;
const NUMBERED_HEADING = /^((\d{1,2}(\.\d{1,2}){0,3})\.?|[IVX]+\.|[A-H]\.)\s+([A-Z][^.!?]{1,90})$/u;
const DOI = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+[A-Za-z0-9])/u;

interface Heading {
  depth: number;
  title: string;
}

function asHeading(text: string): Heading | undefined {
  const single = text.replace(/\s+/gu, " ").trim();
  if (single.length > 100 || text.includes("\n\n")) return undefined;
  if (NAMED_HEADING.test(single)) return { depth: 1, title: single };
  const numbered = NUMBERED_HEADING.exec(single);
  if (numbered === null || single.split(" ").length > 12) return undefined;
  if (!/[A-Za-z]{3,}/u.test(numbered[4]!)) return undefined;
  const number = numbered[2];
  const depth = number === undefined ? 1 : number.split(".").length;
  return { depth, title: numbered[4]!.trim() };
}

function looksLikeEquation(text: string): boolean {
  const single = text.replace(/\s+/gu, " ").trim();
  if (single.length > 240) return false;
  const math = (single.match(/[=+−∑∫∂√≈≤≥×·^_⟨⟩∆Δαβγδεθλμνπρστφχψω]/gu) ?? []).length;
  const words = (single.match(/[A-Za-z]{4,}/gu) ?? []).length;
  return /\(\d+[a-z]?\)\s*$/u.test(single) ? math >= 1 && words <= 6 : math >= 3 && words <= 2;
}

function captionLabel(text: string): { kind: BlockKind; label: string } | undefined {
  const match = CAPTION.exec(text.trim());
  if (match === null) return undefined;
  const word = match[1]!.toLowerCase();
  const number = match[2]!;
  if (word.startsWith("fig")) return { kind: "figure", label: `Fig. ${number}` };
  if (word === "table") return { kind: "table", label: `Table ${number}` };
  return { kind: "caption", label: `${match[1]!.replace(/\.$/u, "")} ${number}` };
}

function detectSupplementStart(doc: RawDocument): number | undefined {
  for (const page of doc.pages) {
    if (page.page <= 1) continue;
    for (const block of page.blocks.slice(0, 3)) {
      const firstLine = block.text.trim().split("\n")[0]!.trim();
      if (firstLine.length <= 80 && SUPPLEMENT_HEADING.test(firstLine)) return page.page;
    }
  }
  return undefined;
}

/**
 * Merge line-level blocks into paragraphs. Extractors often report one block
 * per line for double-spaced manuscripts; a quote spanning two lines would
 * then never match. Two consecutive blocks join when the second sits right
 * below the first in the same column, is not indented, the first did not end
 * short (a paragraph's last line), and neither is a heading or caption.
 * Purely geometric and deterministic, so ids stay stable.
 */
export function mergeLines(blocks: readonly RawBlock[]): RawBlock[] {
  interface Run {
    text: string;
    box: [number, number, number, number];
    firstLeft: number;
    /** Left edge of the lines after the first (a first line may be indented). */
    left: number | undefined;
    /** Right edge of the last line: a short last line ends the paragraph. */
    lastRight: number;
    lineHeight: number;
    single: boolean;
  }
  const out: RawBlock[] = [];
  let run: Run | undefined;
  const flush = () => {
    if (run !== undefined) out.push({ text: run.text, bbox: run.box });
    run = undefined;
  };
  for (const block of blocks) {
    const box = block.bbox;
    const text = block.text.trim();
    if (box === null) {
      flush();
      out.push(block);
      continue;
    }
    const lines = Math.max(1, text.split("\n").length);
    const lineHeight = (box[3] - box[1]) / lines;
    const standalone = asHeading(text) !== undefined || captionLabel(text) !== undefined;
    if (run !== undefined && !standalone) {
      const overlap = Math.min(run.box[2], box[2]) - Math.max(run.box[0], box[0]);
      const gap = box[1] - run.box[3];
      const left = run.left ?? Math.min(run.firstLeft, box[0]);
      const indented = box[0] > left + 6;
      const endedShort = run.lastRight < run.box[2] - 40;
      const headingBefore = run.single && asHeading(run.text) !== undefined;
      const adjacent = overlap > 0.5 * Math.min(run.box[2] - run.box[0], box[2] - box[0]) && gap >= -1 && gap <= 1.3 * Math.max(run.lineHeight, lineHeight);
      if (adjacent && !indented && !endedShort && !headingBefore) {
        run.text = `${run.text}\n${text}`;
        run.box = [Math.min(run.box[0], box[0]), Math.min(run.box[1], box[1]), Math.max(run.box[2], box[2]), Math.max(run.box[3], box[3])];
        run.left = run.left === undefined ? box[0] : Math.min(run.left, box[0]);
        run.lastRight = box[2];
        run.single = false;
        continue;
      }
    }
    flush();
    run = { text, box: [...box], firstLeft: box[0], left: lines > 1 ? box[0] : undefined, lastRight: box[2], lineHeight, single: lines === 1 };
    if (standalone) flush();
  }
  flush();
  return out;
}

/** Apply {@link mergeLines} to every page. */
export function mergeDocument(doc: RawDocument): RawDocument {
  return { ...doc, pages: doc.pages.map((page) => ({ page: page.page, blocks: mergeLines(page.blocks) })) };
}

/** Classify raw blocks into §3.1 blocks with ids. `supplementFrom`: first page of supplement within this document. */
export function classifyBlocks(doc: RawDocument, supplementFrom?: number, allSupplement = false): Block[] {
  const blocks: Block[] = [];
  const sections: string[] = [];
  for (const page of doc.pages) {
    const supplement = allSupplement || (supplementFrom !== undefined && page.page >= supplementFrom);
    const prefix = supplement ? "s" : "p";
    const number = supplement ? page.page - (allSupplement ? 0 : supplementFrom! - 1) : page.page;
    if (supplement && !allSupplement && page.page === supplementFrom) sections.length = 0;
    let n = 0;
    for (const raw of page.blocks as RawBlock[]) {
      const text = raw.text.trim();
      if (text === "") continue;
      const heading = asHeading(text);
      if (heading !== undefined) {
        sections.length = Math.min(sections.length, heading.depth - 1);
        sections.push(heading.title);
      }
      const section = sections.join(" > ");
      const caption = captionLabel(text);
      let kind: BlockKind;
      if (caption !== undefined) kind = caption.kind;
      else if (looksLikeEquation(text)) kind = "equation";
      else if (supplement) kind = "si";
      else if (/method|computational details|simulation details|materials/iu.test(section)) kind = "method";
      else kind = "paragraph";
      n++;
      blocks.push({
        id: `${prefix}${number}.${n}`,
        page: page.page,
        kind,
        section,
        text,
        bbox: raw.bbox,
        ...(caption !== undefined && { label: caption.label }),
      });
    }
  }
  return blocks;
}

function firstDoi(doc: RawDocument): string | null {
  for (const page of doc.pages.slice(0, 2)) {
    for (const block of page.blocks) {
      const match = DOI.exec(block.text);
      if (match !== null) return match[1]!;
    }
  }
  return null;
}

function guessTitle(doc: RawDocument): string | null {
  if (doc.title !== null && doc.title.trim() !== "") return doc.title.trim();
  const first = doc.pages[0]?.blocks.find((block) => block.text.trim().length > 15 && !/arxiv|doi|journal|preprint/iu.test(block.text));
  return first === undefined ? null : first.text.replace(/\s+/gu, " ").trim().slice(0, 300);
}

/** Read an existing `paper/` directory. */
export function loadPaper(dir: string): { paper: PaperMeta; blocks: Block[] } {
  const metaPath = join(dir, "paper.json");
  if (!existsSync(metaPath)) throw new PaperCoreError("NOT_FOUND", `${metaPath} does not exist; run paper_ingest first`);
  return { paper: JSON.parse(readFileSync(metaPath, "utf8")) as PaperMeta, blocks: readJsonl<Block>(join(dir, "blocks.jsonl")) };
}

/** Blocks by id. */
export function blockIndex(blocks: readonly Block[]): Map<string, Block> {
  return new Map(blocks.map((block) => [block.id, block]));
}

function sameBlocks(a: readonly Block[], b: readonly Block[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((block, index) => block.id === b[index]!.id && block.text === b[index]!.text && block.kind === b[index]!.kind);
}

/** Ingest `pdfPath` into `outDir` (conventionally `<work>/paper`). */
export function paperIngest(pdfPath: string, outDir: string, options: IngestOptions = {}): IngestResult {
  const pdf = resolve(pdfPath);
  if (!existsSync(pdf)) throw new PaperCoreError("NOT_FOUND", `${pdf} does not exist`);
  const sha256 = sha256File(pdf);
  const extractor = selectExtractor(options.extractor ?? "auto", options);
  const doc = mergeDocument(extractor.extract(pdf));
  const start = options.supplementStartPage === false ? undefined : (options.supplementStartPage ?? detectSupplementStart(doc));
  const blocks = classifyBlocks(doc, start);
  let supplement: PaperMeta["supplement"];
  if (options.supplementPdf !== undefined) {
    const spdf = resolve(options.supplementPdf);
    if (!existsSync(spdf)) throw new PaperCoreError("NOT_FOUND", `${spdf} does not exist`);
    if (start !== undefined) throw new PaperCoreError("INVALID_INPUT", "the main PDF already contains a supplement section; pass supplementStartPage: false to ingest a separate supplement");
    const sdoc = mergeDocument(extractor.extract(spdf));
    blocks.push(...classifyBlocks(sdoc, undefined, true));
    supplement = { pdf_path: spdf, sha256: sha256File(spdf), pages: sdoc.pages.length };
  }
  const dir = resolve(outDir);
  const metaPath = join(dir, "paper.json");
  if (existsSync(metaPath) && !options.overwrite) {
    const existing = loadPaper(dir);
    if (existing.paper.sha256 === sha256) {
      if (existing.paper.extractor !== doc.extractor || !sameBlocks(existing.blocks, blocks)) {
        throw new PaperCoreError(
          "ID_UNSTABLE",
          `re-ingesting ${pdf} with ${doc.extractor} would change block ids or texts already recorded by ${existing.paper.extractor}; keep the existing ingest or pass overwrite`,
          { existing: existing.paper.extractor, now: doc.extractor },
        );
      }
      return { dir, paper: existing.paper, blocks: existing.blocks, unchanged: true };
    }
    throw new PaperCoreError("INVALID_INPUT", `${dir} already holds a different paper (${existing.paper.sha256}); use another directory or pass overwrite`);
  }
  const paper: PaperMeta = {
    sha256,
    title: guessTitle(doc),
    doi: firstDoi(doc),
    pages: doc.pages.length,
    extractor: doc.extractor,
    ingested_at: (options.now?.() ?? new Date()).toISOString(),
    pdf_path: pdf,
    ...(supplement !== undefined && { supplement }),
  };
  writeFileAtomic(join(dir, "blocks.jsonl"), blocks.map((block) => JSON.stringify(block)).join("\n") + (blocks.length > 0 ? "\n" : ""));
  writeJson(metaPath, paper);
  return { dir, paper, blocks, unchanged: false };
}
