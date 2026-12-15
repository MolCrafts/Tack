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
