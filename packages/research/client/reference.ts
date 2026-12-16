// Research node references for the clipboard and chat. Bundled by build.mjs.
type Node = { name: string } & (
  | { kind: "doc"; id: string }
  | { kind: "run"; latest: { experiment: string; run: string } }
);

export function reference(node: Node) {
  return node.kind === "doc" ? node.id : `molab:experiment/${node.latest.experiment}/run/${node.latest.run}`;
}

export function quote(node: Node) {
  return `> [${node.name}](${reference(node)})\n`;
}
