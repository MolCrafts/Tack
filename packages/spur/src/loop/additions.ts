/**
 * Joins what two branches added at the same place of a file everybody adds to
 * (`shared_files`): a list of tests, a registry. Only where both sides added
 * and neither changed a line that was there; anything else is an agent's to
 * settle. Git's own `merge=union` is not used for this: it pulls out lines both
 * sides have, which can make one wrong function out of two right ones.
 */

const SAYS = /[\p{L}\p{N}]/u;
const lines = (block: readonly string[]) => block.map((line) => line.trim()).filter((line) => line !== "");

/** Whether all of `less` is in `more`, in that order. */
function within(less: readonly string[], more: readonly string[]): boolean {
  let at = 0;
  for (const line of more) if (line === less[at]) at += 1;
  return at === less.length;
}

/** Both additions as one, the first side's first; undefined when they may be two versions of one thing. */
function both(ours: readonly string[], theirs: readonly string[]): readonly string[] | undefined {
  const [a, b] = [lines(ours), lines(theirs)];
  if (within(b, a)) return ours;
  if (within(a, b)) return theirs;
  const known = new Set(a.filter((line) => SAYS.test(line)));
  return b.some((line) => known.has(line)) ? undefined : [...ours, ...theirs];
}

/** The file without its conflicts, or undefined when one of them is more than two additions. `text` has git's `diff3` markers. */
export function joinAdditions(text: string): string | undefined {
  const out: string[] = [];
  let part: "none" | "ours" | "base" | "theirs" = "none";
  let [ours, theirs]: string[][] = [[], []];
  let joined = false;
  for (const line of text.split("\n")) {
    if (/^<{7}( |\r?$)/.test(line)) {
      if (part !== "none") return undefined;
      [part, ours, theirs] = ["ours", [], []];
    } else if (part === "none") out.push(line);
    else if (/^\|{7}( |\r?$)/.test(line)) {
      if (part !== "ours") return undefined;
      part = "base";
    } else if (/^={7}\r?$/.test(line)) {
      if (part !== "base") return undefined;
      part = "theirs";
    } else if (/^>{7}( |\r?$)/.test(line)) {
      const one = part === "theirs" ? both(ours!, theirs!) : undefined;
      if (one === undefined) return undefined;
      out.push(...one);
      [part, joined] = ["none", true];
    } else if (part === "base") return undefined;
    else (part === "ours" ? ours! : theirs!).push(line);
  }
  return part === "none" && joined ? out.join("\n") : undefined;
}
