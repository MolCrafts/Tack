// Screen-space geometry for the shared canvas. Bundled by build.mjs.
interface Item {
  id: string;
  kind: string;
  cls?: string;
  rank: number;
  order: number;
  group?: string;
  chipWidth: number;
}
interface Lane {
  label: string;
  items: { id: string; height?: number }[];
}
export function pitch(k: number) {
  let spacing = 20 * k;
  while (spacing < 12) spacing *= 2;
  while (spacing > 40) spacing /= 2;
  return spacing;
}

// A class stays together unless it cannot fit on a single row.
function wrap(group: Item[], columns: number) {
  const rows: Item[][] = [];
  for (const members of Object.values(Object.groupBy(group, (n) => n.cls ?? n.kind)) as Item[][]) {
    for (let i = 0; i < members.length; i += columns) {
      const chunk = members.slice(i, i + columns);
      if (rows.length && rows.at(-1)!.length + chunk.length <= columns) rows.at(-1)!.push(...chunk);
      else rows.push(chunk);
    }
  }
  return rows;
}

export function ranks(nodes: Item[], width: number, height: number) {
  const groups = Object.values(
    Object.groupBy(
      nodes.toSorted((a, b) => a.rank - b.rank || a.order - b.order || a.id.localeCompare(b.id)),
      (n) => n.rank,
    ),
  ) as Item[][];
  let best = { k: -Infinity, rows: [] as Item[][] };
  const widest = Math.max(...groups.map((g) => g.length));
  for (let columns = 1; columns <= widest; columns++) {
    const rows = groups.flatMap((group) => wrap(group, columns));
    const w = Math.max(...rows.map((row) => row.length)) * 252 - 36;
    const h = rows.reduce((sum, row) => sum + (row.some((n) => n.kind === "run") ? 100 : 78) + 60, -60);
    // Titles and labels never shrink. Fit the fixed content first, then scale the gaps.
    const count = Math.max(...rows.map((row) => row.length));
    const dx = count === 1 ? (width - 32) / w : (width - 32 - count * 216) / ((count - 1) * 36);
    const dy =
      rows.length === 1 ? (height - 112) / h : (height - 112 - h + (rows.length - 1) * 60) / ((rows.length - 1) * 60);
    const scale = Math.min(1, dx, dy);
    const k = scale >= 0.6 ? scale : Math.min(0.59, (width - 32) / w, (height - 112) / h);
    if (k >= best.k) best = { k, rows };
  }
  return best;
}

export function layered(rows: Item[][], k: number, width: number) {
  const overview = k < 0.6,
    card = k > 1.4;
  const nodes: (Item & { x: number; y: number; w: number; h: number })[] = [],
    labels = [];
  let y = 0;
  if (overview) {
    // Chip text never scales. Repack in screen pixels, reserving a gutter for class labels.
    const gutter = Math.min(132, width * 0.29);
    const space = Math.max(100, width - gutter - 32);
    const groups = Object.values(Object.groupBy(rows.flat(), (n) => n.rank)) as Item[][];
    for (const group of groups) {
      let x = gutter;
      labels.push({ text: group[0]!.group ?? group[0]!.cls ?? group[0]!.kind, y: y + 8, w: gutter - 8 });
      for (const node of group) {
        const w = Math.min(space, node.chipWidth);
        if (x > gutter && x + w > gutter + space) {
          x = gutter;
          y += 40;
        }
        nodes.push({ ...node, x, y, w, h: 32 });
        x += w + 8;
      }
      y += 44 + 32 * k;
    }
  } else {
    const w = card ? 320 : 216;
    const gap = Math.max(20, 36 * k);
    const count = Math.max(...rows.map((row) => row.length));
    for (const row of rows) {
      let x = ((count - row.length) * (w + gap)) / 2;
      for (const node of row) {
        const h = (node.kind === "run" ? 100 : 78) + (card ? 100 : 0);
        nodes.push({ ...node, x, y, w, h });
        x += w + gap;
      }
      y += Math.max(...nodes.slice(-row.length).map((n) => n.h)) + Math.max(32, 60 * k);
    }
  }
  return { nodes, labels, w: Math.max(...nodes.map((n) => n.x + n.w)), h: Math.max(...nodes.map((n) => n.y + n.h)) };
}

export function lanes(groups: Lane[], k: number, width: number) {
  const nodes = [],
    labels = [];
  let y = 0;
  const w = Math.max(200, (width - 32) * Math.max(1, k));
  for (const group of groups) {
    labels.push({ text: group.label, y, w });
    y += 28;
    for (const node of group.items) {
      const h = k < 0.6 ? 40 : (node.height ?? 64);
      nodes.push({ ...node, x: 0, y, w, h });
      y += h + 8;
    }
    y += 16;
  }
  return { nodes, labels, w, h: y };
}
