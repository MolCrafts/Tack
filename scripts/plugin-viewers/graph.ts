// Reduce a workflow to recorded tree edges for the initial view. Bundled by build.mjs.
export function backbone<T extends { from: string; to: string }>(nodes: { id: string }[], edges: T[]) {
  const seen = new Set<string>(),
    tree: T[] = [];
  const roots = nodes.filter((n) => !edges.some((e) => e.to === n.id));
  for (const start of [...roots, ...nodes]) {
    if (seen.has(start.id)) continue;
    const queue = [start.id];
    seen.add(start.id);
    for (const id of queue)
      for (const edge of edges) {
        if (edge.from !== id || seen.has(edge.to)) continue;
        seen.add(edge.to);
        queue.push(edge.to);
        tree.push(edge);
      }
  }
  return tree;
}

// Everything upstream and downstream of a node, following link direction only, so
// siblings that merely share an ancestor stay out.
export function lineage<T extends { from: string; to: string }>(links: T[], id: string) {
  const forward = Map.groupBy(links, (l) => l.from),
    backward = Map.groupBy(links, (l) => l.to);
  const walk = (next: Map<string, T[]>, end: "from" | "to") => {
    const seen = new Set<string>(),
      stack = [id];
    while (stack.length)
      for (const l of next.get(stack.pop()!) ?? [])
        if (!seen.has(l[end])) {
          seen.add(l[end]);
          stack.push(l[end]);
        }
    return seen;
  };
  const after = walk(forward, "to"),
    before = walk(backward, "from");
  const edges = new Set(
    links.filter(
      (l) =>
        ((l.from === id || after.has(l.from)) && after.has(l.to)) ||
        ((l.to === id || before.has(l.to)) && before.has(l.from)),
    ),
  );
  return { nodes: new Set([id, ...after, ...before]), edges };
}
