/**
 * PDF text extractors behind one adapter (§3.1): PyMuPDF first, then
 * `pdftotext -layout`. When neither is usable the caller gets an explicit
 * EXTRACTOR_UNAVAILABLE error; nothing degrades silently past this chain.
 */
import { spawnSync } from "node:child_process";
import { PaperCoreError } from "../errors.js";
import { PYMUPDF_SCRIPT } from "./pymupdf-script.js";

/** One raw text block in reading order, before classification. */
export interface RawBlock {
  text: string;
  /** `[x0, y0, x1, y1]` in PDF points, when the extractor knows it. */
  bbox: [number, number, number, number] | null;
}

export interface RawPage {
  /** 1-based page number within the PDF. */
  page: number;
  blocks: RawBlock[];
}

export interface RawDocument {
  /** `name@version`, recorded in paper.json. */
  extractor: string;
  /** Document metadata title, when the PDF has one. */
  title: string | null;
  pages: RawPage[];
}

export interface Extractor {
  readonly name: "pymupdf" | "pdftotext";
  /** The extractor's version, or `undefined` when it cannot run here. */
  available(): string | undefined;
  extract(pdfPath: string): RawDocument;
}

export interface ExtractorOptions {
  /**
   * How to run the PyMuPDF helper: an argv prefix that runs a Python with
   * PyMuPDF importable. Default: `$PAPER_CORE_PYTHON` when set, else
   * `uv run --no-project --with pymupdf python`.
   */
  python?: readonly string[];
  /** The `pdftotext` executable (default `pdftotext`). */
  pdftotext?: string;
  /** Per-call timeout in milliseconds (default 300 000). */
  timeoutMs?: number;
}

const MAX_BUFFER = 512 * 1024 * 1024;

function pythonArgv(options: ExtractorOptions): string[] {
  if (options.python !== undefined) return [...options.python];
  const env = process.env.PAPER_CORE_PYTHON?.trim();
  if (env !== undefined && env !== "") return [env];
  return ["uv", "run", "--no-project", "--quiet", "--with", "pymupdf", "python"];
}

export function pymupdfExtractor(options: ExtractorOptions = {}): Extractor {
  const argv = pythonArgv(options);
  const timeout = options.timeoutMs ?? 300_000;
  let version: string | null | undefined;
  const run = (args: string[]) =>
    spawnSync(argv[0]!, [...argv.slice(1), "-I", "-c", PYMUPDF_SCRIPT, ...args], { encoding: "utf8", timeout, maxBuffer: MAX_BUFFER });
  return {
    name: "pymupdf",
    available() {
      if (version === undefined) {
        const result = run(["--version"]);
        version = result.status === 0 ? result.stdout.trim() || null : null;
      }
      return version ?? undefined;
    },
    extract(pdfPath) {
      const result = run([pdfPath]);
      if (result.status !== 0) {
        throw new PaperCoreError("EXTRACTOR_FAILED", `PyMuPDF failed on ${pdfPath}: ${(result.stderr || String(result.error ?? "")).trim().slice(-2000)}`);
      }
      const parsed = JSON.parse(result.stdout) as { version: string; title: string | null; pages: RawPage[] };
      return { extractor: `pymupdf@${parsed.version}`, title: parsed.title, pages: parsed.pages };
    },
  };
}

/** Paragraphs of a `pdftotext -layout` page: runs of non-blank lines. */
function layoutBlocks(pageText: string): RawBlock[] {
  return pageText
    .split(/\n\s*\n/u)
    .map((chunk) => chunk.replace(/[ \t]+$/gmu, "").trim())
    .filter((chunk) => chunk !== "")
    .map((text) => ({ text, bbox: null }));
}

export function pdftotextExtractor(options: ExtractorOptions = {}): Extractor {
  const bin = options.pdftotext ?? "pdftotext";
  const timeout = options.timeoutMs ?? 300_000;
  let version: string | null | undefined;
  return {
    name: "pdftotext",
    available() {
      if (version === undefined) {
        const result = spawnSync(bin, ["-v"], { encoding: "utf8", timeout });
        const match = /version\s+([\w.]+)/u.exec(`${result.stdout}${result.stderr}`);
        version = result.error === undefined && match !== null ? match[1]! : null;
      }
      return version ?? undefined;
    },
    extract(pdfPath) {
      const ver = this.available();
      const result = spawnSync(bin, ["-layout", "-enc", "UTF-8", pdfPath, "-"], { encoding: "utf8", timeout, maxBuffer: MAX_BUFFER });
      if (result.status !== 0) throw new PaperCoreError("EXTRACTOR_FAILED", `pdftotext failed on ${pdfPath}: ${result.stderr.trim().slice(-2000)}`);
      const pages = result.stdout.split("\f");
      if (pages.length > 0 && pages[pages.length - 1]!.trim() === "") pages.pop();
      return { extractor: `pdftotext@${ver ?? "unknown"}`, title: null, pages: pages.map((text, index) => ({ page: index + 1, blocks: layoutBlocks(text) })) };
    },
  };
}

export type ExtractorChoice = "auto" | "pymupdf" | "pdftotext";

/** The first usable extractor of the chosen chain, or an explicit error. */
export function selectExtractor(choice: ExtractorChoice = "auto", options: ExtractorOptions = {}): Extractor {
  const chain = choice === "pymupdf" ? [pymupdfExtractor(options)] : choice === "pdftotext" ? [pdftotextExtractor(options)] : [pymupdfExtractor(options), pdftotextExtractor(options)];
  for (const extractor of chain) if (extractor.available() !== undefined) return extractor;
  throw new PaperCoreError(
    "EXTRACTOR_UNAVAILABLE",
    `no PDF extractor is usable (tried ${chain.map((item) => item.name).join(", ")}): install PyMuPDF (or set PAPER_CORE_PYTHON) or poppler-utils`,
  );
}
