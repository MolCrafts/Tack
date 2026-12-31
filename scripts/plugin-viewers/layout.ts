// Screen-space geometry for the shared canvas. Bundled by build.mjs.
import type { Loop } from "./graph.ts";
interface Item {
  id: string;
  kind: string;
  status?: string;
  cls?: string;
  rank: number;
  order: number;
  parallel?: unknown;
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

const nodeHeight = (node: Item) => (node.kind === "run" ? 100 : node.kind === "Task" ? 84 : 78);
export function ranks(nodes: Item[], width: number, height: number) {
  const groups = Array.from(
    Map.groupBy(
      nodes.toSorted((a, b) => a.rank - b.rank || a.order - b.order || a.id.localeCompare(b.id)),
      (n) => n.rank,
    ).values(),
  );
  const columns = Math.max(1, Math.floor((width - 32 + 36) / 252));
  const rows: Item[][] = [];
  for (const layer of groups) for (let i = 0; i < layer.length; i += columns) rows.push(layer.slice(i, i + columns));
  const h = rows.reduce((sum, row) => sum + Math.max(...row.map(nodeHeight)) + 60, -60);
  const k = h + 112 <= height && width >= 248 ? 1 : Math.max(0.15, Math.min(0.59, (height - 112) / h, (width - 32) / 216));
  return { k, rows };
}

/** Left-to-Right rank grouping: each rank becomes a vertical column flowing from left (rank 0) to right. */
export function ranksHorizontal(nodes: Item[], width: number, height: number) {
  const groups = Array.from(
    Map.groupBy(
      nodes.toSorted((a, b) => a.rank - b.rank || a.order - b.order || a.id.localeCompare(b.id)),
      (n) => n.rank,
    ).values(),
  );
  const cols = groups.length;
  const maxStack = Math.max(1, ...groups.map((g) => g.length));
  const totalW = cols * 216 + Math.max(0, cols - 1) * 72;
  const totalH = maxStack * 86 + Math.max(0, maxStack - 1) * 16;
  const fitW = totalW + 48 <= width;
  const fitH = totalH + 140 <= height;
  const k =
    fitW && fitH
      ? 1
      : Math.max(0.18, Math.min(0.59, (width - 48) / Math.max(216, totalW), (height - 140) / Math.max(86, totalH)));
  return { k, rows: groups };
}

/** Left-to-Right layered layout: rank 0 on the left, higher ranks flowing smoothly rightward. */
export function layeredHorizontal(
  columns: Item[][],
  k: number,
  width: number,
  heights = new Map<string, number>(),
) {
  const overview = k < 0.6,
    card = k > 1.4;
  const nodes: (Item & Box)[] = [];
  const space = Math.max(240, width - 32);
  const nCols = Math.max(1, columns.length);
  let colGap = overview ? 44 : Math.max(96, Math.round(112 * Math.min(1.15, k)));
  const rowGap = overview ? 8 : Math.max(14, Math.round(18 * Math.min(1.2, k)));

  // In overview mode, fit all rank columns cleanly inside the viewport width so the entire L->R graph is visible at once.
  let rawWidths = columns.map((col) =>
    overview
      ? Math.max(96, ...col.map((item) => Math.min(200, item.chipWidth)))
      : card
        ? 300
        : 212,
  );
  if (overview && nCols > 1) {
    const need = rawWidths.reduce((a, b) => a + b, 0) + (nCols - 1) * colGap;
    if (need > space) {
      colGap = Math.max(14, Math.min(32, Math.floor((space * 0.14) / (nCols - 1))));
      const budget = Math.max(nCols * 80, space - (nCols - 1) * colGap);
      // Equalize compression gently so short root chips (e.g. "goal") remain readable instead of collapsing to 1 letter.
      const base = Math.floor(budget / nCols);
      const weights = rawWidths.map((w) => Math.max(base, Math.min(w, Math.round(base * 1.45))));
      const sum = weights.reduce((a, b) => a + b, 0);
      rawWidths = weights.map((w) => Math.max(82, Math.floor((w / sum) * budget)));
    }
  }

  const placedCols: (Item & Box)[][] = [];
  let x = 0;

  columns.forEach((col, idx) => {
    const colW = rawWidths[idx]!;
    let y = 0;
    const placed: (Item & Box)[] = [];
    for (const item of col) {
      const h = overview ? 32 : card ? (heights.get(item.id) ?? 166) : nodeHeight(item);
      placed.push({ ...item, x, y, w: colW, h });
      y += h + rowGap;
    }
    placedCols.push(placed);
    x += colW + colGap;
  });

  const tallest = Math.max(1, ...placedCols.map((c) => (c.length ? bottom(c.at(-1)!) : 0)));
  for (const col of placedCols) {
    const colH = col.length ? bottom(col.at(-1)!) : 0;
    const shiftY = Math.round((tallest - colH) / 2);
    for (const n of col) {
      n.y += shiftY;
      nodes.push(n);
    }
  }

  return {
    nodes,
    frames: [] as (Loop & Box & { rail: number })[],
    labels: [] as { text: string; y: number; w: number }[],
    w: nodes.length ? Math.max(...nodes.map((n) => n.x + n.w)) : 0,
    h: nodes.length ? Math.max(...nodes.map(bottom)) : 0,
  };
}

/** Smooth horizontal cubic Bézier curves connecting upstream (left) to downstream (right). */
export function bezierRoutes(
  nodes: (Box & { id: string; rank?: number })[],
  links: { from: string; to: string; role?: string; status?: string }[],
  measure: (text: string) => number,
) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const occupied: Box[] = [...nodes];
  return links.map((link) => {
    const a = byId.get(link.from)!;
    const b = byId.get(link.to)!;
    // Flow left -> right from the lower-x node to the higher-x node
    const [u, v] = a.x <= b.x ? [a, b] : [b, a];
    const sameCol = Math.abs(u.x - v.x) < 2;
    let d: string;
    let mid: Point;
    if (sameCol) {
      const x1 = u.x + u.w,
        y1 = u.y + u.h / 2;
      const x2 = v.x + v.w,
        y2 = v.y + v.h / 2;
      const bulge = Math.max(36, Math.min(72, Math.abs(y2 - y1) * 0.35));
      d = `M${x1.toFixed(1)} ${y1.toFixed(1)} C${(x1 + bulge).toFixed(1)} ${y1.toFixed(1)} ${(x2 + bulge).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      mid = { x: x1 + bulge * 0.75, y: (y1 + y2) / 2 };
    } else {
      const x1 = u.x + u.w,
        y1 = u.y + u.h / 2;
      const x2 = v.x,
        y2 = v.y + v.h / 2;
      const dx = Math.max(32, (x2 - x1) * 0.48);
      d = `M${x1.toFixed(1)} ${y1.toFixed(1)} C${(x1 + dx).toFixed(1)} ${y1.toFixed(1)} ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      // Exact cubic Bézier midpoint at t = 0.5
      mid = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
    }
    const w = measure(link.role ?? "") + 12;
    const box = { x: mid.x - w / 2, y: mid.y - 11, w, h: 22 };
    let label: Point | undefined;
    if (link.role && !occupied.some((n) => overlap(box, n))) {
      occupied.push(box);
      label = mid;
    }
    return { ...link, link, d, label };
  });
}
export function layered(
  rows: Item[][],
  k: number,
  width: number,
  heights = new Map<string, number>(),
  loops: Loop[] = [],
  flow = false,
) {
  const overview = k < 0.6,
    card = k > 1.4;
  const nodes: (Item & Box & { trunk?: number })[] = [];
  const layers = Map.groupBy(rows.flat(), (n) => n.rank);
  const space = Math.max(100, width - 40);
  const gap = overview ? 8 : Math.max(20, 36 * k);
  const lines: (typeof nodes)[] = [];
  let y = 0;
  for (const layer of layers.values()) {
    let x = 0;
    const block: (typeof nodes)[] = [[]];
    for (const item of layer) {
      const w = overview ? Math.min(space, item.chipWidth) : card ? 320 : 216;
      if (!flow && x && x + w > space) {
        block.push([]);
        x = 0;
      }
      block
        .at(-1)!
        .push({ ...item, x, y: 0, w, h: overview ? 32 : card ? (heights.get(item.id) ?? 170) : nodeHeight(item) });
      x += w + gap;
    }
    const widest = Math.max(...block.map((row) => row.at(-1)!.x + row.at(-1)!.w));
    for (const [index, row] of block.entries()) {
      const shift = (widest - row.at(-1)!.x - row.at(-1)!.w) / 2;
      for (const node of row) {
        node.y = y;
        node.x += shift;
        if (index) node.trunk = -12;
      }
      lines.push(row);
      y += Math.max(...row.map((n) => n.h)) + (overview ? 16 : Math.max(32, 60 * k));
    }
    if (overview) y += flow ? 12 : 22;
  }
  const extent = (line: typeof nodes) => line.at(-1)!.x + line.at(-1)!.w + line[0]!.x;
  const widest = Math.max(...lines.map(extent));
  for (const line of lines) {
    const shift = (widest - extent(line)) / 2;
    for (const n of line) {
      n.x += shift;
      if (n.trunk !== undefined) n.trunk += shift;
      nodes.push(n);
    }
  }
  // Insert the header and bottom gutter around each interval, innermost first.
  const frames: (Loop & Box & { rail: number })[] = [];
  for (const loop of loops.toSorted((a, b) => a.body.length - b.body.length)) {
    const body = nodes.filter((n) => loop.body.includes(n.id));
    if (!body.length) continue;
    const contents = [...body, ...frames.filter((f) => loop.body.includes(f.until))];
    const top = Math.min(...contents.map((n) => n.y)),
      end = Math.max(...contents.map(bottom));
    const rail = Math.max(...contents.map((n) => n.x + n.w)) + 36;
    const left = Math.min(...contents.map((n) => n.x)) - 12;
    const w = Math.max(408, Math.min(30, loop.iterations?.length ?? 0) * 19 + 175, rail + 108 - left);
    const x = left - (w - (rail + 108 - left)) / 2;
    for (const n of [...nodes, ...frames]) if (n.y >= top) n.y += n.y >= end ? 86 : 66;
    frames.push({ ...loop, x, y: top, w, h: end - top + 76, rail });
  }
  const all = [...nodes, ...frames];
  const shift = -Math.min(...all.map((n) => n.x));
  for (const n of all) n.x += shift;
  for (const frame of frames) frame.rail += shift;
  for (const n of nodes) if (n.trunk !== undefined) n.trunk += shift;
  return {
    nodes,
    frames: frames.reverse(),
    labels: [],
    w: Math.max(...all.map((n) => n.x + n.w)),
    h: Math.max(...all.map(bottom)),
  };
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
  nodes: (Box & { id: string; trunk?: number; rank?: number })[],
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
        const next =
          i === end
            ? middle(v)
            : v.trunk !== undefined && row.items[0]?.rank === v.rank
              ? v.trunk
              : gaps.reduce((p, q) => (Math.abs(p - ideal) < Math.abs(q - ideal) ? p : q));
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
    const w = measure(link.role ?? "") + 12;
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
