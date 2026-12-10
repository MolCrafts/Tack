/**
 * JSON as the flow's files spell it: keys sorted, two-space indentation, a
 * trailing newline, non-ASCII text kept as is; and the canonical form used for
 * digests (keys sorted, no whitespace). Numbers the flow stores as reals (an
 * analysis threshold) keep their real spelling (`1.0`, not `1`): wrap them in
 * {@link Real}.
 */
import { createHash } from "node:crypto";

/** A number the flow stores as a real. */
export class Real {
  constructor(readonly value: number) {}
}

export type Json = null | boolean | number | string | Real | Json[] | { [key: string]: Json };

function number(value: number, real: boolean): string {
  if (!Number.isFinite(value)) throw new Error("JSON cannot hold NaN or Infinity");
  if (real && Number.isInteger(value)) return `${value}.0`;
  return String(value);
}

function stringOf(value: string): string {
  // Non-ASCII stays as is; control characters and quotes are escaped as in standard JSON.
  return JSON.stringify(value);
}

function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).filter((key) => value[key] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function encode(value: unknown, indent: number | null, depth: number, sort = true): string {
  if (value === null) return "null";
  if (value instanceof Real) return number(value.value, true);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return number(value, false);
  if (typeof value === "string") return stringOf(value);
  const pad = indent === null ? "" : `\n${" ".repeat(indent * (depth + 1))}`;
  const close = indent === null ? "" : `\n${" ".repeat(indent * depth)}`;
  const comma = indent === null ? "," : ",";
  const colon = indent === null ? ":" : ": ";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[${value.map((item) => `${pad}${encode(item, indent, depth + 1, sort)}`).join(comma)}${close}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = sort ? sortedKeys(record) : Object.keys(record).filter((key) => record[key] !== undefined);
    if (keys.length === 0) return "{}";
    return `{${keys.map((key) => `${pad}${stringOf(key)}${colon}${encode(record[key], indent, depth + 1, sort)}`).join(comma)}${close}}`;
  }
  throw new Error(`cannot encode ${typeof value} as JSON`);
}

/** The text of a flow JSON file (sorted, indented, trailing newline). */
export function fileText(value: unknown): string {
  return `${encode(value, 2, 0)}\n`;
}

/** Printed output of a flow command (sorted, indented, no trailing newline added here). */
export function printed(value: unknown): string {
  return encode(value, 2, 0);
}

/** Printed output in the object's own key order (refusals print `ready` before `error`). */
export function printedInOrder(value: unknown): string {
  return encode(value, 2, 0, false);
}

/** The canonical serialization used for digests. */
export function canonical(value: unknown): string {
  return encode(value, null, 0);
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** SHA-256 of the canonical serialization. */
export function canonicalSha256(value: unknown): string {
  return sha256Hex(Buffer.from(canonical(value), "utf8"));
}
