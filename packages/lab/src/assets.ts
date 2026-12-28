/**
 * Asset slots (molab `workspace/asset_repository.py`): `assets/<slot>/` holds
 * one asset, its bytes and `asset.json`. The same title (of the same run, for
 * a product) replaces it and keeps its id.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson, writeJsonAtomic } from "./files.js";
import { contentDigest, type JsonValue, nameHash, ref, uuid7 } from "./protocol.js";

/** Who is responsible for a fact (`workspace/history.py`, `AgentRef`). */
export interface AgentRef {
  id: string;
  type: "person" | "software" | "workflow" | "executor" | "system";
  name?: string;
}

/** Options for an asset registration. */
export interface AssetInput {
  title: string;
  /** The file or directory copied into the asset slot. */
  source: string;
  createdBy: AgentRef;
  mediaType?: string;
  tags?: Record<string, string>;
  /** Provenance of an import (default: the source's path). */
  uri?: string;
}

/** A registered asset. */
export interface AssetRecord {
  id: string;
  ref: string;
  dir: string;
  path: string;
}

interface Occupant {
  id?: unknown;
  title?: unknown;
  origin?: { run_id?: unknown };
}

/** A copy that a process left behind when it ended is removed after this long. */
const LEFT_MS = 24 * 3600_000;

let sequence = 0;

/**
 * The slot of a title: molab's own name for it, or, when another asset has
 * that (molab refuses the title then; many titles without Latin letters all
 * give `asset`), the same with a hash of the title.
 */
function slotFor(assets: string, slot: string, title: string, runId: JsonValue | undefined): { dir: string; occupant: Occupant | undefined } {
  const other = `${slot}-${nameHash(title)}`;
  const at = (name: string) => ({ dir: join(assets, name), occupant: readJson<Occupant>(join(assets, name, "asset.json")) });
  const ours = ({ occupant }: { occupant: Occupant | undefined }): boolean => occupant?.title === title && occupant.origin?.run_id === runId;
  const [first, second] = [at(slot), at(other)];
  if (ours(first)) return first;
  if (ours(second) || existsSync(first.dir)) return second;
  return first;
}

/** What an earlier write of this slot left: the asset it had set aside, when its place is empty, and half-made copies. */
function recover(assets: string, dir: string): void {
  const aside = asideOf(assets, dir);
  if (existsSync(aside)) {
    if (existsSync(dir)) rmSync(aside, { recursive: true, force: true });
    else renameSync(aside, dir);
  }
  for (const name of readdirSync(assets)) {
    const path = join(assets, name);
    if (/^\..+\.\d+\.\d+\.tmp$/u.test(name) && Date.now() - (statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > LEFT_MS) rmSync(path, { recursive: true, force: true });
  }
}

const asideOf = (assets: string, dir: string): string => join(assets, `.${basename(dir)}.old`);

/** Put `made` in the place of `dir`, which stays as it was when that fails. */
function swap(assets: string, made: string, dir: string): void {
  const aside = asideOf(assets, dir);
  const had = existsSync(dir);
  if (had) renameSync(dir, aside);
  try {
    renameSync(made, dir);
  } catch (error) {
    if (had) renameSync(aside, dir);
    throw error;
  }
  rmSync(aside, { recursive: true, force: true });
}

/** Write an asset into `container/assets`: the whole slot is made beside the old one, which it then replaces. */
export function writeSlot(container: string, slot: string, input: AssetInput, origin: Record<string, JsonValue>): AssetRecord {
  const assets = join(container, "assets");
  mkdirSync(assets, { recursive: true });
  for (const name of [slot, `${slot}-${nameHash(input.title)}`]) recover(assets, join(assets, name));
  const { dir, occupant } = slotFor(assets, slot, input.title, origin.run_id);
  const id = typeof occupant?.id === "string" ? occupant.id : uuid7();
  const file = statSync(input.source).isDirectory() ? "payload" : basename(input.source);
  const made = join(assets, `.${basename(dir)}.${process.pid}.${++sequence}.tmp`);
  try {
    mkdirSync(made);
    cpSync(input.source, join(made, file), { recursive: true });
    writeJsonAtomic(join(made, "asset.json"), {
      id,
      title: input.title,
      content: contentDigest(join(made, file)),
      media_type: input.mediaType ?? null,
      origin,
      file,
      created_at: new Date().toISOString(),
      created_by: input.createdBy,
      tags: input.tags ?? {},
    });
    swap(assets, made, dir);
  } catch (error) {
    rmSync(made, { recursive: true, force: true });
    throw error;
  }
  return { id, ref: ref({ asset: id }), dir, path: join(dir, file) };
}
