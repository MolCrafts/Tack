/**
 * What an agent leaves for the next one on the same item. It is part of the
 * step's answer, so the journal has it (./journal.ts `handovers`), also after
 * the run was carried on.
 */
export interface Handover {
  files: { path: string; shows: string }[];
  decided: string;
  open: string;
  test: string;
}

/** A handover and the step that gave it. */
export type Handed = Handover & { step: string };

/** Files and steps a prompt takes over: the newest. */
const FILES = 30;
const STEPS = 6;

/** What was handed over so far, oldest first, as the next prompt carries it. */
export function handedOver(all: readonly Handed[]): string {
  // The last one who opened a file knows best what is in it now.
  const files = new Map<string, string>();
  for (const { files: some } of all)
    for (const { path, shows } of some ?? []) {
      files.delete(path);
      files.set(path, shows);
    }
  const said = all.slice(-STEPS).flatMap(({ step, decided, open, test }) => {
    const parts = [decided && `decided: ${decided}`, open && `open: ${open}`, test && `quickest test: ${test}`].filter(Boolean);
    return parts.length === 0 ? [] : [`${step}: ${parts.join(" | ")}`];
  });
  if (files.size === 0 && said.length === 0) return "";
  return (
    "HANDOVER from the agents who worked on this item before you. Build on it: open a file named here when you are about to change it or have a reason to doubt what is said, not to find out again what is written here. The files are right where the two differ.\n" +
    (files.size > 0 ? `Files:\n${[...files].slice(-FILES).map(([path, shows]) => `- ${path}: ${shows}`).join("\n")}\n` : "") +
    (said.length > 0 ? `Steps, oldest first:\n${said.map((one) => `- ${one}`).join("\n")}\n` : "") +
    "\n"
  );
}
