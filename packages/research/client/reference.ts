// Research node references for the clipboard and chat. Bundled by build.mjs.
type Node = { name: string } & (
  | { kind: "doc"; id: string }
  | { kind: "run"; latest: { experiment: string; run: string } }
);

/** The run a molab ref names, if it names one: `molab:experiment/<e>/run/<r>[/execution/<x>]`, also with the project in front, as Tack once wrote it. */
export const runOfRef = (ref: string): string | undefined => /^molab:(?:project\/[^/]+\/)?experiment\/[^/]+\/run\/([^/]+)/.exec(ref)?.[1];

export function reference(node: Node) {
  return node.kind === "doc" ? node.id : `molab:experiment/${node.latest.experiment}/run/${node.latest.run}`;
}

export function quote(node: Node) {
  return `> [${node.name}](${reference(node)})\n`;
}

type Draft = {
  draft: string;
  phase: string;
  occurrences: readonly { offset: number; length: number }[];
};

export function quoteEdit(node: Node, { draft, phase, occurrences }: Draft, { start, end }: { start: number; end: number }) {
  // The insertion span counts a reference chip as one character. The draft expands its label.
  let offset = start;
  for (const chip of occurrences) {
    if (chip.offset >= offset) break;
    offset += chip.length - 1;
  }
  const prefix = draft.slice(0, offset);
  const text = (prefix && !prefix.endsWith("\n") ? "\n" : "") + quote(node);
  // Only setDraft creates a final empty paragraph. Keep inline edits span-based
  // so the editor preserves the suffix, reference chips and claimed commands.
  if (phase === "plain" && !occurrences.length && end === draft.length) return { draft: prefix + text };
  return { text };
}
