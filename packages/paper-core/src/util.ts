/** Small shared helpers: hashing, canonical JSON, JSONL, quote normalization, UUIDv7. */
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256File(path: string): string {
  return sha256Hex(readFileSync(path));
}

/** JSON with object keys sorted at every level and no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    return text === undefined ? "null" : text;
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** `sha256:<hex>` of a value's canonical JSON. */
export function contentHash(value: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(value))}`;
}

export function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const rows: T[] = [];
  const lines = readFileSync(path, "utf8").split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    if (line === "") continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      throw new Error(`${path}:${index + 1}: not a JSON line`);
    }
  }
  return rows;
}

export function appendJsonl(path: string, row: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(row)}\n`);
}

/** Write a file atomically (temp file + rename in the same directory). */
export function writeFileAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, path);
}

export function writeJson(path: string, value: unknown): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * The §3.3 normalization for quote matching: Unicode NFKC, case folded,
 * every run of whitespace collapsed to one space, trimmed. Nothing else:
 * digits and punctuation are compared exactly.
 */
export function normalizeForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

const DIGIT = /\p{Nd}/u;
const SIGN = /[-+\u2212]/u;
/** What continues a number after its mantissa: an exponent marker. */
const EXPONENT = /^(?:e[-+\u2212]?\p{Nd}|\s*[×x·*]\s*10(?:\p{Nd}|\s*\^|\s*[-+\u2212]|$)|\s*\^|\s*10[-\u2212]\p{Nd}|[\u2070-\u209f\u00b2\u00b3\u00b9])/u;

/**
 * Whether the match at `at` keeps every number whole: a quote that starts or
 * ends with a digit (or a decimal point next to one) must not cut a longer
 * number in the source. `0.22` does not match `0.225`, `12` not `123`, `2022`
 * not `2022.5`, and `22` not `-22`/`0.22`; `2022` still matches `2022.` at the
 * end of a sentence.
 */
function wholeNumbers(hay: string, at: number, needle: string): boolean {
  const end = at + needle.length;
  const first = needle[0]!;
  const last = needle[needle.length - 1]!;
  const before = hay[at - 1] ?? "";
  const before2 = hay[at - 2] ?? "";
  const after = hay[end] ?? "";
  const after2 = hay[end + 1] ?? "";
  if (DIGIT.test(first) || (first === "." && DIGIT.test(needle[1] ?? ""))) {
    if (DIGIT.test(before)) return false;
    if ((before === "." || before === ",") && DIGIT.test(before2)) return false;
    if (DIGIT.test(first) && SIGN.test(before) && !/[\p{L}\p{Nd}]/u.test(before2)) return false;
  }
  if (DIGIT.test(last) || (last === "." && DIGIT.test(needle[needle.length - 2] ?? ""))) {
    if (DIGIT.test(after)) return false;
    if (DIGIT.test(last) && (after === "." || after === ",") && DIGIT.test(after2)) return false;
    // A mantissa followed by its exponent is one number: 1.23e-4, 2.5×10^-3, 2.5 x 10−3, 4·10⁵ (NFKC turns superscripts into plain digits and minus signs).
    if (EXPONENT.test(hay.slice(end, end + 12))) return false;
  }
  if (DIGIT.test(first)) {
    // Nor may a quote start inside an exponent: "4 kj" out of "1.23e-4 kj", "3 m" out of "10^3 m".
    const lead = hay.slice(Math.max(0, at - 4), at);
    if (/\p{Nd}e[-+\u2212]?$/u.test(lead) || /\^[-+\u2212]?$/u.test(lead) || /10[-\u2212]$/u.test(lead)) return false;
  }
  return true;
}

/**
 * Whether `quote` occurs in `text` under {@link normalizeForMatch}, without
 * cutting a number at either end of the quote (§3.3: numbers are never
 * fuzzy). An empty quote never hits.
 */
export function quoteHits(text: string, quote: string): boolean {
  const needle = normalizeForMatch(quote);
  if (needle === "") return false;
  const hay = normalizeForMatch(text);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (wholeNumbers(hay, at, needle)) return true;
  }
  return false;
}

/** RFC 9562 UUIDv7 (millisecond timestamp + random). */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  let ms = BigInt(now);
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
