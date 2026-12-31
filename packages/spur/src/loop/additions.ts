/**
 * Joins what two branches added at the same place of a file everybody adds to
 * (`shared_files`): a list of tests, a registry. Only where both sides added
 * and neither changed a line that was there; anything else is an agent's to
 * settle. Git's own `merge=union` is not used for this: it pulls out lines both
 * sides have, which can make one wrong function out of two right ones.
 */

/** A conflict without a line that was there before, as git's `diff3` style marks it. */
const CONFLICT = /^<{7}(?: .*)?\r?\n([^]*?)^\|{7}(?: .*)?\r?\n={7}\r?\n([^]*?)^>{7}(?: .*)?(?:\r?\n|$)/gm;
const MARK = /^(<{7}|\|{7}|={7}|>{7})( |\r?$)/m;

const lines = (block: string) => block.split("\n").map((line) => line.trim()).filter(Boolean);

/** Whether all of `less` is in `more`, in that order. */
function within(less: readonly string[], more: readonly string[]): boolean {
  let at = 0;
  for (const line of more) if (line === less[at]) at += 1;
  return at === less.length;
}

/** Both additions as one, the first side's first; undefined when they may be two versions of one thing. */
function both(ours: string, theirs: string): string | undefined {
  const [a, b] = [lines(ours), lines(theirs)];
  if (within(b, a)) return ours;
  if (within(a, b)) return theirs;
  // Brackets alone are no sign of that.
  return b.some((line) => /[\p{L}\p{N}]/u.test(line) && a.includes(line)) ? undefined : ours + theirs;
}

/** The file without its conflicts, or undefined when one of them is more than two additions. */
export function joinAdditions(text: string): string | undefined {
  let settled = 0;
  const out = text.replace(CONFLICT, (conflict, ours: string, theirs: string) => {
    const one = MARK.test(ours + theirs) ? undefined : both(ours, theirs);
    if (one !== undefined) settled += 1;
    return one ?? conflict;
  });
  return settled > 0 && !/^(<{7}|\|{7}|>{7})( |\r?$)/m.test(out) ? out : undefined;
}
