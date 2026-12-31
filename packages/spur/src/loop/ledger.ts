/**
 * The run's ledger, a Markdown file with one list for each state of an item.
 * The census writes the ranked `## pending`; everything else is moved here, by
 * program, when an item ended. An entry begins with the slug of its item.
 */
import { existsSync, readFileSync } from "node:fs";
import { writeAtomic } from "@tack/lab";
import type { Item, Settled, Suggestion } from "./types.js";

const SECTIONS = ["pending", "in_progress", "done", "blocked", "handed_over", "findings"] as const;
type Section = (typeof SECTIONS)[number];
const SECTION_OF = { merged: "done", handed_over: "handed_over", blocked: "blocked", in_progress: "in_progress" } as const;

const EMPTY = `# Spur ledger\n\n${SECTIONS.map((name) => `## ${name}\n`).join("\n")}`;

/** The slug a list entry begins with, whatever marks it. */
const slugOf = (line: string): string | undefined => /^(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?[*`_]*([\w.-]*\w)/.exec(line)?.[1];
const short = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 600);

export interface Booking {
  ended: readonly Settled[];
  /** A lasting fix against what recurs, proposed and not begun. */
  proposed?: Item | undefined;
  today: string;
}

/** The ledger after these items ended. */
export function booked(text: string, { ended, proposed, today }: Booking): string {
  const last = new Map(ended.map((entry) => [entry.slug, entry]));
  const gone = new Set([...last.values()].flatMap(({ slug, outcome, note }) => [slug, ...(outcome === "merged" ? (note.closes ?? []) : [])]));
  const out: string[] = [];
  let dropping = false;
  let section = "";
  for (const line of text.split("\n")) {
    if (line.startsWith("#")) [dropping, section] = [false, line];
    else if (section !== "## findings" && slugOf(line) !== undefined) dropping = gone.has(slugOf(line)!);
    else if (line.trim() === "") dropping = false;
    if (!dropping) out.push(line);
  }
  const add = (name: Section, lines: readonly string[]): void => {
    if (lines.length === 0) return;
    let at = out.findIndex((line) => line.trim() === `## ${name}`);
    if (at === -1) at = out.push("", `## ${name}`) - 1;
    const next = out.findIndex((line, i) => i > at && line.startsWith("## "));
    let end = next === -1 ? out.length : next;
    while (end > at + 1 && out[end - 1]!.trim() === "") end -= 1;
    out.splice(end, 0, ...(end === at + 1 ? [""] : []), ...lines);
  };
  for (const { slug, outcome, note } of last.values()) {
    const facts = [note.closes?.length && `closes ${note.closes.join(", ")}`, note.why, note.decision && `decided: ${note.decision}`, note.speed && `speed: ${note.speed}`, outcome !== "merged" && note.branch && `branch ${note.branch}`, note.waits_for?.length && `waits for ${note.waits_for.join(", ")}`, note.evidence?.length && `evidence: ${note.evidence.join(", ")}`];
    add(SECTION_OF[outcome], [`- ${slug} (${today}): ${short(facts.filter(Boolean).join("; ") || outcome)}`]);
  }
  const known = out.join("\n");
  const left = [...last.values()].filter(({ outcome }) => outcome === "merged").flatMap(({ slug, follow_ups = [] }) => follow_ups.map((one: Suggestion) => ({ ...one, slug })));
  add("pending", left.filter(({ title }) => !known.includes(title)).map(({ title, where, change, fault, slug }) => `- ${fault ? "" : "(review) "}${short(`${title} (${where}): ${change}`)} [seen at ${slug}]`));
  if (proposed !== undefined && !known.includes(proposed.slug)) add("pending", [`- ${proposed.slug}: ${short(`${proposed.title}: ${proposed.acceptance}`)}`]);
  return out.join("\n");
}

/** The ledger on disk; without a checkout (a test) there is none. */
export function ledger(path: string, cwd: string | undefined) {
  const file = cwd === undefined ? undefined : path.replace("<repo>", cwd);
  return {
    /** Creates it where there is none, for the census to read. */
    ensure(): void {
      if (file !== undefined && !existsSync(file)) writeAtomic(file, EMPTY);
    },
    book(booking: Booking): void {
      if (file !== undefined) writeAtomic(file, booked(existsSync(file) ? readFileSync(file, "utf8") : EMPTY, booking));
    },
  };
}
