// Graph edges in a citation index point from the citing document to its source. Built by build.mjs.
import { documentState } from "./state.ts";
export interface Link {
  from: string;
  to: string;
  role?: string;
}
export function lineage<T extends Link>(links: T[], id: string) {
  const outgoing = Map.groupBy(links, (l) => l.from);
  const nodes = new Set([id]),
    edges = new Set<T>();
  for (const node of nodes)
    for (const edge of outgoing.get(node) ?? []) {
      edges.add(edge);
      nodes.add(edge.to);
    }
  return { nodes, edges };
}
export function citationLayers<T extends Link>(ids: string[], links: T[]) {
  const outgoing = Map.groupBy(
    links.toSorted((a, b) => a.to.localeCompare(b.to)),
    (l) => l.from,
  );
  const ranks = new Map<string, number>(),
    active = new Set<string>(),
    dropped = new Set<T>();
  function visit(id: string): number {
    if (ranks.has(id)) return ranks.get(id)!;
    active.add(id);
    let depth = 0;
    for (const edge of outgoing.get(id) ?? []) {
      if (active.has(edge.to)) {
        console.warn("Dropped cyclic citation", edge.from, edge.to, edge.role);
        dropped.add(edge);
        continue;
      }
      depth = Math.max(depth, visit(edge.to) + 1);
    }
    active.delete(id);
    ranks.set(id, depth);
    return depth;
  }
  for (const id of ids.toSorted()) visit(id);
  return { ranks, links: links.filter((e) => !dropped.has(e)) };
}
export function citations<T extends { id: string; cls?: string; status?: string | null }>(nodes: T[], edges: Link[]) {
  const { ranks, links } = citationLayers(
    nodes.map((n) => n.id),
    edges,
  );
  const targets = new Map<string, T[]>();
  for (const m of nodes.filter((n) => n.cls === "Milestone"))
    for (const id of lineage(links, m.id).nodes) {
      const list = targets.get(id) ?? [];
      list.push(m);
      targets.set(id, list);
    }
  return {
    links,
    nodes: nodes.map((n, order) => ({
      ...n,
      order,
      rank: ranks.get(n.id),
      progress: documentState({ ...n, cls: n.cls ?? "" }, targets.get(n.id)),
    })),
  };
}
export interface Loop {
  until: string;
  body: string[];
  on_exit: string | null;
  iterations?: unknown[];
}
export function workflowGraph<T extends { id: string }>(
  tasks: T[],
  edges: Link[],
  loops: Loop[],
  parallels: { body: string }[],
) {
  const links = edges.filter((e) => !loops.some((l) => l.until === e.from && l.body.includes(e.to)));
  for (const l of loops)
    if (l.on_exit && tasks.some((t) => t.id === l.on_exit) && !links.some((e) => e.from === l.until && e.to === l.on_exit))
      links.push({ from: l.until, to: l.on_exit, role: "exit" });
  const reversed = links.map((link) => ({ from: link.to, to: link.from, link }));
  const ranked = citationLayers(
    tasks.map((t) => t.id),
    reversed,
  );
  return {
    nodes: tasks.map((n, order) => ({
      ...n,
      order,
      rank: ranked.ranks.get(n.id),
      parallel: parallels.find((p) => p.body === n.id),
    })),
    links: ranked.links.map((e) => e.link),
  };
}
