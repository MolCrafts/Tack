/**
 * What is known about each area of the target, kept in one file per area
 * (`<repo>/.tack/spur/areas/<id>.md`), so that an agent begins where others
 * stopped instead of reading the same files again. The text comes from
 * agents (the census begins a brief, the bookkeeping goes on with it) and is
 * written here only. An author gets all of it; whoever judges the work of
 * others gets the facts, never what the authors decided and why.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "@tack/lab";

const PARTS = {
  code: { title: "Code map", facts: true },
  oracle: { title: "Where the oracle has it", facts: true },
  commands: { title: "Build and test", facts: true },
  conventions: { title: "Conventions and decisions", facts: false },
  pitfalls: { title: "Pitfalls, and what was tried in vain", facts: false },
} as const;
type Part = keyof typeof PARTS;
const NAMES = Object.keys(PARTS) as Part[];
type Brief = Partial<Record<Part, string>>;

/** A part left out stays as it is. */
export type BriefChange = { area: string } & Brief;

/** Characters one part may have: every prompt of the area carries it. */
export const PART_LIMIT = 2_000;

/** Cut at the end of a line where it is too long. */
const fit = (text: string): string => (text.length <= PART_LIMIT ? text : text.slice(0, Math.max(text.lastIndexOf("\n", PART_LIMIT), 0) || PART_LIMIT));

export class Briefs {
  private readonly kept: Map<string, Brief>;

  /** Without `dir` they last as long as the run. */
  constructor(
    private readonly areas: readonly { id: string; name: string }[],
    private readonly dir?: string,
  ) {
    this.kept = new Map(areas.map(({ id }) => [id, this.read(id)]));
  }

  /** Another area, which begins with the brief of the one it comes from. */
  add({ id }: { id: string; name: string }, from: string): void {
    const own = this.read(id);
    const brief = Object.keys(own).length > 0 ? own : this.kept.get(from)!;
    this.kept.set(id, brief);
    if (Object.keys(brief).length > 0) this.write(id, brief);
  }

  /** Those nobody has written yet. */
  missing(): string[] {
    return this.ids.filter((id) => Object.keys(this.kept.get(id)!).length === 0);
  }

  get ids(): string[] {
    return this.areas.map(({ id }) => id);
  }

  /** The brief as a prompt carries it: "" where there is none. `facts`: for an agent that judges. */
  text(area: string | undefined, facts = false): string {
    // An item without an area belongs to the only one there is.
    const id = area ?? (this.areas.length === 1 ? this.areas[0]!.id : "");
    const brief = this.kept.get(id) ?? {};
    const parts = NAMES.filter((name) => brief[name] && (!facts || PARTS[name].facts)).map((name) => `${PARTS[name].title}: ${brief[name]}`);
    return parts.length === 0 ? "" : `AREA BRIEF of ${id}, from those who worked here before; where it differs, the files are right:\n${parts.join("\n")}\n\n`;
  }

  /** Takes over what agents wrote; returns what was cut or refused, to be logged. */
  put(changes: readonly BriefChange[] = []): string[] {
    const said: string[] = [];
    for (const change of changes) {
      const id = this.areas.length === 1 ? this.areas[0]!.id : change.area;
      if (!this.kept.has(id)) {
        said.push(`brief of ${id}: there is no such area`);
        continue;
      }
      const next = { ...this.kept.get(id) };
      for (const name of NAMES) {
        const text = change[name]?.trim();
        if (!text) continue;
        next[name] = fit(text);
        if (next[name] !== text) said.push(`brief of ${id}: ${PARTS[name].title} was cut from ${text.length} to ${next[name].length} characters`);
      }
      this.kept.set(id, next);
      this.write(id, next);
    }
    return said;
  }

  private write(id: string, brief: Brief): void {
    if (this.dir === undefined) return;
    const { name } = this.areas.find((area) => area.id === id)!;
    const parts = NAMES.filter((part) => brief[part]).map((part) => `## ${PARTS[part].title}\n\n${brief[part]!.replace(/^## /gm, "### ")}\n`);
    writeAtomic(join(this.dir, `${id}.md`), `# ${name}\n\nWhat Spur's agents know about this area. Spur writes this file; a correction made here is read by the next run.\n\n${parts.join("\n")}`);
  }

  private read(id: string): Brief {
    const file = this.dir && join(this.dir, `${id}.md`);
    if (!file || !existsSync(file)) return {};
    const sections = new Map(readFileSync(file, "utf8").split(/^## /m).slice(1).map((section) => [section.split("\n", 1)[0]!.trim(), section.slice(section.indexOf("\n") + 1).trim()]));
    return Object.fromEntries(NAMES.map((part) => [part, fit(sections.get(PARTS[part].title) ?? "")]).filter(([, text]) => text));
  }
}
