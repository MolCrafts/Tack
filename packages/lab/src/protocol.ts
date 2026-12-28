/**
 * The pieces of molab's on-disk protocol a writer must reproduce exactly:
 * ids, canonical hashes, directory names and references. Nothing here imports
 * molab; each function names the molab function it mirrors so the two can be
 * compared when molab's format moves.
 */
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const REF_SCHEME = "molab:";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

let lastMs = -1;
let counter = 0n;

/** A UUIDv7 (`molab.ids.generate_uuid7`): 48-bit milliseconds, then a monotonic random tail. */
export function uuid7(now: number = Date.now()): string {
  if (now > lastMs) {
    lastMs = now;
    counter = BigInt(`0x${randomBytes(10).toString("hex")}`) & ((1n << 74n) - 1n);
  } else {
    counter = (counter + 1n) & ((1n << 74n) - 1n);
  }
  const randA = counter >> 62n;
  const randB = counter & ((1n << 62n) - 1n);
  const value = ((BigInt(lastMs) & ((1n << 48n) - 1n)) << 80n) | (0x7n << 76n) | (randA << 64n) | (0b10n << 62n) | randB;
  const hex = value.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Python's `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** `molab.ids.compute_definition_hash`. */
export function definitionHash(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}

/** An experiment's `definition_hash` (`workspace/experiment.py`, `_experiment_definition_hash`), for an unbound experiment. */
export function experimentDefinitionHash(record: { name: string; description: string; tags: string[]; parameter_space: Record<string, JsonValue> }): string {
  return definitionHash({
    name: record.name,
    description: record.description,
    tags: record.tags,
    parameter_space: record.parameter_space,
    n_replicas: 1,
    seeds: null,
    default_target: null,
    workflow_document: null,
  });
}

/** A run's `definition_hash` (`workspace/run.py`, `compute_run_definition_hash`). */
export function runDefinitionHash(experimentRevisionId: string, parameters: Record<string, JsonValue>, inputAssetIds: string[] = []): string {
  return definitionHash({ experiment_revision_id: experimentRevisionId, parameters, workflow_snapshot: null, input_asset_ids: inputAssetIds });
}

/** `molab.ids.slugify` (ASCII, or Unicode letters for document names). */
export function slugify(text: string, maxLength = 50, allowUnicode = false): string {
  let slug = text.toLowerCase().replace(/[\s_]+/gu, "-");
  slug = slug.replace(allowUnicode ? /[^\p{L}\p{N}_-]/gu : /[^a-z0-9-]/g, "");
  slug = slug.replace(/^-+|-+$/g, "").replace(/-+/g, "-");
  return [...slug].slice(0, maxLength).join("");
}

/** Eight hex characters from a `sha256:` hash (`workspace/naming.py`, `_short`). */
function short(fallback: string): string {
  const bare = fallback.includes(":") ? fallback.slice(fallback.lastIndexOf(":") + 1) : fallback;
  const cleaned = bare.toLowerCase().replace(/[^0-9a-f]/g, "");
  if (cleaned.length >= 8) return cleaned.slice(0, 8);
  return createHash("sha256").update(fallback || "molab").digest("hex").slice(0, 8);
}

/** Eight hex characters that stand for a name whose slug says nothing or is taken. */
export const nameHash = (name: string): string => short(`sha256:${createHash("sha256").update(name).digest("hex")}`);

/** Directory name of a project or experiment (`naming.entity_slug`). */
export function entitySlug(name: string, fallback: string): string {
  return slugify(name) || short(fallback);
}

function token(value: unknown): string {
  let text: string;
  if (typeof value === "boolean") text = value ? "yes" : "no";
  else if (Array.isArray(value)) text = value.map(token).join("-");
  else if (value !== null && typeof value === "object") {
    text = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${token(key)}${token(item)}`)
      .join("-");
  } else text = String(value);
  return text.replace(/[^A-Za-z0-9._=+-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
}

const MAX_RUN_SLUG = 96;

/** Directory name of a run: its parameters as sorted `key=value` joined by `_` (`naming.run_slug`). */
export function runSlug(parameters: Record<string, JsonValue>, fallback: string): string {
  const keys = Object.keys(parameters).sort();
  if (keys.length === 0) return short(fallback);
  const parts = keys.map((key) => `${token(key)}=${token(parameters[key])}`);
  let slug = parts.filter((part) => part !== "").join("_").replace(/_{2,}/g, "_").replace(/^_+|_+$/g, "");
  if (slug === "") return short(fallback);
  if (slug.length > MAX_RUN_SLUG) slug = `${slug.slice(0, MAX_RUN_SLUG - 9).replace(/_+$/, "")}_${short(fallback)}`;
  return slug;
}

const slugPart = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** Directory name of an asset slot: `<title>`, or `<run>--<title>` for a run's product (`asset_repository.asset_slug`). */
export function assetSlug(title: string, runName?: string): string {
  const titlePart = slugPart(title) || "asset";
  if (runName === undefined) return titlePart;
  const runPart = slugPart(runName);
  if (runPart === "") throw new Error(`run name ${JSON.stringify(runName)} has no slug characters`);
  return `${runPart}--${titlePart}`;
}

/** `naming.execution_slug`: `e01`, `e02`, … */
export function executionSlug(seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) throw new Error(`execution sequence starts at 1, got ${seq}`);
  return `e${String(seq).padStart(2, "0")}`;
}

/** The attempt number of an execution directory name, or undefined. */
export function executionSeq(slug: string): number | undefined {
  const match = /^e(\d+)$/.exec(slug);
  return match === null ? undefined : Number(match[1]);
}

/** A `molab:` reference (`workspace/refs.py`, `MolabRef.__str__`): a project alone, an experiment with what is under it, or an asset. */
export function ref(parts: { project: string } | { experiment: string; run?: string; execution?: string } | { asset: string }): string {
  if ("asset" in parts) return `${REF_SCHEME}asset/${parts.asset}`;
  if ("project" in parts) return `${REF_SCHEME}project/${parts.project}`;
  if (parts.execution !== undefined && parts.run === undefined) throw new Error("an execution reference needs a run");
  const segments: string[] = [];
  segments.push("experiment", parts.experiment);
  if (parts.run !== undefined) segments.push("run", parts.run);
  if (parts.execution !== undefined) segments.push("execution", parts.execution);
  return REF_SCHEME + segments.join("/");
}

/** `molab.ids.compute_content_hash` and the byte size, of a file or a directory tree. */
export function contentDigest(path: string): { digest: string; size: number; kind: "file" | "directory" } {
  const hash = createHash("sha256");
  if (!statSync(path).isDirectory()) {
    const bytes = readFileSync(path);
    hash.update(bytes);
    return { digest: `sha256:${hash.digest("hex")}`, size: bytes.length, kind: "file" };
  }
  const files: string[][] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(relative(path, full).split(sep));
    }
  };
  walk(path);
  // Python sorts Path objects part by part, not as one string.
  files.sort((a, b) => {
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
    }
    return a.length - b.length;
  });
  let size = 0;
  for (const parts of files) {
    const bytes = readFileSync(join(path, ...parts));
    size += bytes.length;
    hash.update(Buffer.from(`${parts.join("/")}\0`, "utf8"));
    hash.update(bytes);
    hash.update(Buffer.from([0]));
  }
  return { digest: `sha256:${hash.digest("hex")}`, size, kind: "directory" };
}
