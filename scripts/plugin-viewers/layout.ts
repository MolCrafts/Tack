// Screen-space geometry for the shared canvas. Bundled by build.mjs.
interface Item {
  id: string;
  kind: string;
  status?: string;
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

const nodeHeight = (node: Item) => (node.kind === "run" ? 100 : !node.cls && node.status ? 84 : 78);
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
    const h = rows.reduce((sum, row) => sum + Math.max(...row.map(nodeHeight)) + 60, -60);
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

export function layered(rows: Item[][], k: number, width: number, heights = new Map<string, number>()) {
  const overview = k < 0.6,
    card = k > 1.4;
  const nodes: (Item & { x: number; y: number; w: number; h: number })[] = [],
    labels = [];
  let y = 0;
  if (overview) {
    // Chip text never scales. Repack in screen pixels, reserving a gutter for class labels,
    // then centre every line on the widest one.
    const gutter = Math.min(132, width * 0.29);
    const space = Math.max(100, width - gutter - 32);
    const groups = Object.values(Object.groupBy(rows.flat(), (n) => n.rank)) as Item[][];
    const lines: (Item & { x: number; y: number; w: number; h: number })[][] = [];
    for (const group of groups) {
      let x = 0;
      labels.push({ text: group[0]!.group ?? group[0]!.cls ?? group[0]!.kind, y: y + 8, w: gutter - 8 });
      lines.push([]);
      for (const node of group) {
        const w = Math.min(space, node.chipWidth);
        if (x > 0 && x + w > space) {
          x = 0;
          y += 40;
          lines.push([]);
        }
        lines.at(-1)!.push({ ...node, x, y, w, h: 32 });
        x += w + 8;
      }
      y += 44 + 32 * k;
    }
    const extent = (line: { x: number; w: number }[]) => line.at(-1)!.x + line.at(-1)!.w;
    const widest = Math.max(...lines.map(extent));
    for (const line of lines) {
      const shift = gutter + (widest - extent(line)) / 2;
      for (const node of line) nodes.push({ ...node, x: node.x + shift });
    }
  } else {
    const w = card ? 320 : 216;
    const gap = Math.max(20, 36 * k);
    const count = Math.max(...rows.map((row) => row.length));
    for (const row of rows) {
      let x = ((count - row.length) * (w + gap)) / 2;
      for (const node of row) {
        const h = card ? (heights.get(node.id) ?? 170) : nodeHeight(node);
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
  const w = Math.min(1280, Math.max(200, (width - 32) * Math.max(1, k)));
  for (const group of groups) {
    if (group.label) {
      labels.push({ text: group.label, y, w });
      y += 28;
    }
    for (const node of group.items) {
      const h = k < 0.6 ? 40 : (node.height ?? 64);
      nodes.push({ ...node, x: 0, y, w, h });
      y += h + 8;
    }
    y += 16;
  }
  return { nodes, labels, w, h: y };
}

type Box = { x: number; y: number; w: number; h: number };
type Point = { x: number; y: number };
const middle = (n: Box) => n.x + n.w / 2;
const bottom = (n: Box) => n.y + n.h;
const overlap = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < bottom(b) && b.y < bottom(a);

// Each intervening row gets a virtual vertex in the nearest free gutter.
// Horizontal movement is confined to the open bands above and below that row.
export function routes(
  nodes: (Box & { id: string })[],
  links: { from: string; to: string; role?: string; status?: string }[],
  measure: (text: string) => number,
) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const rows = Array.from(
    Map.groupBy(nodes, (n) => n.y),
    ([y, items]) => ({
      y,
      items: items.toSorted((a, b) => a.x - b.x),
      end: Math.max(...items.map(bottom)),
    }),
  ).sort((a, b) => a.y - b.y);
  const occupied: Box[] = [...nodes];
  return links.map((link) => {
    const a = byId.get(link.from)!,
      b = byId.get(link.to)!;
    const [u, v] = a.y <= b.y ? [a, b] : [b, a];
    const start = rows.findIndex((row) => row.y === u.y),
      end = rows.findIndex((row) => row.y === v.y);
    const candidates: Point[] = [];
    const points: Point[] = [];
    const add = (x: number, y: number) => points.push({ x, y });
    if (start === end) {
      const y = u.y - 14;
      add(middle(u), u.y);
      add(middle(u), y);
      add(middle(v), y);
      add(middle(v), v.y);
      candidates.push({ x: (middle(u) + middle(v)) / 2, y });
    } else {
      let x = middle(u);
      add(x, bottom(u));
      for (let i = start + 1; i <= end; i++) {
        const row = rows[i]!,
          prev = rows[i - 1]!;
        const y = (prev.end + row.y) / 2;
        const ideal = middle(u) + ((middle(v) - middle(u)) * (i - start)) / (end - start);
        const gaps = row.items.map((n, j) => (j ? (n.x + row.items[j - 1]!.x + row.items[j - 1]!.w) / 2 : n.x - 12));
        const last = row.items.at(-1)!;
        gaps.push(last.x + last.w + 12);
        const next = i === end ? middle(v) : gaps.reduce((p, q) => (Math.abs(p - ideal) < Math.abs(q - ideal) ? p : q));
        add(x, y);
        add(next, y);
        candidates.push({ x: (x + next) / 2, y });
        x = next;
      }
      add(x, v.y);
    }
    const clean = points.filter((p, i) => !i || p.x !== points[i - 1]!.x || p.y !== points[i - 1]!.y);
    let d = `M${clean[0]!.x} ${clean[0]!.y}`;
    for (let i = 1; i < clean.length - 1; i++) {
      const p = clean[i]!;
      const near = (q: Point) => ({
        x: p.x + Math.sign(q.x - p.x) * Math.min(7, Math.abs(q.x - p.x) / 2),
        y: p.y + Math.sign(q.y - p.y) * Math.min(7, Math.abs(q.y - p.y) / 2),
      });
      const before = near(clean[i - 1]!),
        after = near(clean[i + 1]!);
      d += ` L${before.x} ${before.y} Q${p.x} ${p.y} ${after.x} ${after.y}`;
    }
    d += ` L${clean.at(-1)!.x} ${clean.at(-1)!.y}`;
    const w = measure("@" + link.role) + 12;
    const label =
      link.role &&
      candidates.find(({ x, y }) => {
        const box = { x: x - w / 2, y: y - 12, w, h: 24 };
        if (occupied.some((n) => overlap(box, n))) return false;
        occupied.push(box);
        return true;
      });
    return { ...link, link, d, label };
  });
}
