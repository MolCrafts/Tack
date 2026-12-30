/**
 * What is known about each area of the target, kept in one file per area
 * (`<repo>/.tack/spur/areas/<id>.md`), so that an agent begins where others
 * stopped instead of reading the same files again. The text comes from
 * agents (the census begins a brief, the bookkeeping goes on with it) and is
 * written here only. An author gets all of it; whoever judges the work of
 * others gets the facts, never what the authors decided and why.
 */
import { readFileSync } from "node:fs";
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

/** A part left out stays as it is. */
export type BriefChange = { area: string } & Partial<Record<Part, string>>;

/** Characters one part may have: every prompt of the area carries it. */
export const PART_LIMIT = 2_000;

/** Cut at the end of a line where it is too long. */
const fit = (text: string): string => (text.length <= PART_LIMIT ? text : text.slice(0, Math.max(text.lastIndexOf("\n", PART_LIMIT), 0) || PART_LIMIT));

export class Briefs {
  private readonly kept = new Map<string, Partial<Record<Part, string>>>();

  /** Without `dir` they last as long as the run. */
  constructor(
    private readonly areas: readonly { id: string; name: string }[],
    private readonly dir?: string,
  ) {
    for (const { id } of areas) this.kept.set(id, this.read(id));
  }

  /** The area of an item: its own, or the only one there is. */
  private areaOf(area: string | undefined): string | undefined {
    return area ?? (this.areas.length === 1 ? this.areas[0]!.id : undefined);
  }

  /** Another area, which begins with the brief of the one it comes from. */
  add(area: { id: string; name: string }, from: string): void {
    const brief = this.read(area.id);
    this.kept.set(area.id, Object.keys(brief).length > 0 ? brief : { ...this.kept.get(from) });
    if (Object.keys(this.kept.get(area.id)!).length > 0) this.write(area.id, this.kept.get(area.id)!);
  }

  /** Those nobody has written yet. */
  missing(): string[] {
    return this.areas.filter(({ id }) => Object.keys(this.kept.get(id) ?? {}).length === 0).map(({ id }) => id);
  }

  get ids(): string[] {
    return this.areas.map(({ id }) => id);
  }

  /** The brief as a prompt carries it: "" where there is none. `facts`: for an agent that judges. */
  text(area: string | undefined, facts = false): string {
    const id = this.areaOf(area);
    const brief = id === undefined ? undefined : this.kept.get(id);
    const parts = NAMES.filter((name) => brief?.[name] && (!facts || PARTS[name].facts)).map((name) => `${PARTS[name].title}: ${brief![name]}`);
    return parts.length === 0 ? "" : `AREA BRIEF of ${id}, kept by those who worked here before you; where the files say something else, the files are right:\n${parts.join("\n")}\n\n`;
  }

  /** Takes over what agents wrote; returns what was cut or refused, to be logged. */
  put(changes: readonly BriefChange[] | undefined): string[] {
    const said: string[] = [];
    for (const change of changes ?? []) {
      const id = this.areas.length === 1 ? this.areas[0]!.id : change.area;
      const brief = this.kept.get(id);
      if (brief === undefined) {
        said.push(`brief of ${id}: there is no such area`);
        continue;
      }
      const next = { ...brief };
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

  private write(id: string, brief: Partial<Record<Part, string>>): void {
    if (this.dir === undefined) return;
    const name = this.areas.find((area) => area.id === id)!.name;
    const parts = NAMES.filter((part) => brief[part]).map((part) => `## ${PARTS[part].title}\n\n${brief[part]!.replace(/^## /gm, "### ")}\n`);
    writeAtomic(join(this.dir, `${id}.md`), `# ${name}\n\nWhat Spur's agents know about this area. Spur writes this file; a correction made here is read by the next run.\n\n${parts.join("\n")}`);
  }

  private read(id: string): Partial<Record<Part, string>> {
    if (this.dir === undefined) return {};
    let text: string;
    try {
      text = readFileSync(join(this.dir, `${id}.md`), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const sections = new Map(text.split(/^## /m).slice(1).map((section) => [section.split("\n", 1)[0]!.trim(), section.slice(section.indexOf("\n") + 1).trim()]));
    return Object.fromEntries(NAMES.flatMap((part) => (sections.get(PARTS[part].title) ? [[part, fit(sections.get(PARTS[part].title)!)]] : [])));
  }
}
