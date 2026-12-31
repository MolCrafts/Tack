/** Only frozen operator materials may substantiate a design claim. The reviewed
 * brief remains byte-identical. Its machine-derived locations live in trace. */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { FlowError, fileSha256, listing, removeTree, writeAtomic } from "./files.js";
import { canonicalSha256, sha256Hex } from "./json.js";
import { inside, splitLines } from "./research.js";
import { briefFiles, isObject, type Obj } from "./stage-inputs.js";
import { readJson } from "../shared/task.js";

interface Source {
  text: string;
  stored: string;
  source_sha256: string;
  text_sha256: string;
}

const textRoot = "inputs/source-text";
const exec = promisify(execFile);

/** Runs beside the event loop: intake is called inside `tack web`, where a slow document would stop every session. */
async function pdfText(name: string, path: string, output: string): Promise<void> {
  try {
    await exec("pdftotext", ["-layout", "-enc", "UTF-8", path, output], { timeout: 90000 });
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") throw new FlowError("PDF text extraction failed for " + name + ": pdftotext is not installed (it comes with Poppler)");
    throw new FlowError("PDF text extraction failed for " + name + ". Check the document: " + String((error as { stderr?: unknown }).stderr ?? error).trim().slice(0, 300));
  }
}

export async function indexSources(task: string, mode: string) {
  const cache = join(task, textRoot);
  removeTree(cache);
  if (mode === "validate-only") return undefined;
  const materials = join(task, "inputs/materials");
  const files = listing(materials);
  const sources: Source[] = [];
  for (const file of files) {
    const ext = extname(file.path).toLowerCase();
    if (![".txt", ".md", ".pdf"].includes(ext)) continue;
    const text = "source-" + (sources.length + 1) + (ext === ".md" ? ".md" : ".txt");
    const path = join(materials, file.path);
    const output = join(cache, text);
    mkdirSync(cache, { recursive: true });
    if (ext === ".pdf") await pdfText(file.path, path, output);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(ext === ".pdf" ? output : path)).replace(/\r\n?/g, "\n");
    if (!body.trim()) throw new FlowError("no extractable text in " + file.path);
    writeAtomic(output, body);
    sources.push({ text, stored: file.path, source_sha256: file.sha256, text_sha256: sha256Hex(body) });
  }
  return sources.length ? { materials_sha256: canonicalSha256(files), sources } : undefined;
}

/** Check input files and their one-time extraction, including all directory entries. */
export function checkedSources(task: string, config: Obj): Source[] {
  const index = config.citation_index;
  if (index === undefined) return [];
  const files = listing(inside(task, "inputs/materials"));
  if (!isObject(index) || !Array.isArray(index.sources) || !index.sources.length ||
      canonicalSha256(files) !== index.materials_sha256) throw new FlowError("citation materials changed");
  const originals = new Map(files.map((f) => [f.path, f.sha256]));
  const texts = new Map(listing(inside(task, textRoot)).map((f) => [f.path, f.sha256]));
  for (const entry of index.sources as unknown[]) {
    if (!isObject(entry) || typeof entry.text !== "string" || !/^source-[1-9]\d*\.(txt|md)$/.test(entry.text) ||
        typeof entry.stored !== "string" || typeof entry.source_sha256 !== "string" || typeof entry.text_sha256 !== "string" ||
        originals.get(entry.stored) !== entry.source_sha256 || texts.get(entry.text) !== entry.text_sha256) {
      throw new FlowError("citation source or extracted text changed");
    }
    texts.delete(entry.text);
  }
  if (texts.size) throw new FlowError("unbound extracted text");
  return index.sources as Source[];
}

export function checkCitations(task: string, sources: Source[], evidence: unknown) {
  if (!sources.length) return undefined;
  if (!Array.isArray(evidence) || !evidence.length) throw new FlowError("brief requires nonempty evidence with source, quote and finding");
  const cache = new Map<string, string>();
  const citations = (evidence as unknown[]).map((ref, i) => {
    if (!isObject(ref) || typeof ref.source !== "string" || typeof ref.quote !== "string" || !ref.quote.trim() ||
        typeof ref.finding !== "string" || !ref.finding.trim()) throw new FlowError("invalid evidence entry " + i);
    const source = ref.source.replace(/^materials\//, "");
    const item = sources.find((s) => s.text === source);
    if (!item) throw new FlowError("unknown citation source for evidence entry " + i);
    const body = cache.get(source) ?? readFileSync(inside(task, join(textRoot, source)), "utf8");
    if (!cache.has(source) && sha256Hex(body) !== item.text_sha256) throw new FlowError("citation text changed");
    cache.set(source, body);
    const quote = ref.quote.replace(/\r\n?/g, "\n");
    const start = body.indexOf(quote);
    if (start < 0) throw new FlowError("exact quote not found in " + source + " for evidence entry " + i);
    const prefix = body.slice(0, start);
    const byteStart = Buffer.byteLength(prefix);
    const page = item.stored.toLowerCase().endsWith(".pdf") ? prefix.split("\f").length : null;
    return {
      source, quote, finding: ref.finding, source_sha256: item.source_sha256, text_sha256: item.text_sha256,
      byte_start: byteStart, byte_end: byteStart + Buffer.byteLength(quote),
      start_line: splitLines(prefix + "x").length, end_line: splitLines(prefix + quote).length,
      start_page: page, end_page: page === null ? null : page + quote.slice(0,-1).split("\f").length - 1,
    };
  });
  return { schema_version: 1, evidence: citations };
}

export function verifiedBriefCitations(task: string, manifest: Obj, config: Obj) {
  const sources = checkedSources(task, config);
  if (!sources.length) return undefined;
  const brief = briefFiles(task);
  const receipt = manifest.brief;
  if (!isObject(receipt) || receipt.json_sha256 !== fileSha256(brief.json) || receipt.markdown_sha256 !== fileSha256(brief.markdown)) {
    throw new FlowError("citation brief missing or changed after review");
  }
  const report = checkCitations(task, sources, readJson<Obj>(brief.json)?.evidence);
  if (canonicalSha256(report) !== receipt.citations_sha256) throw new FlowError("citation record changed after review");
  return report;
}
