/** Where the dots and ribbons of the swarm go. Pure, so it is tested without a browser. */
import type { Group } from "../src/views.ts";

const GOLDEN = Math.PI * (3 - Math.sqrt(5));
/** Between two dots of a cluster, at most, by the room there is: a handful of agents stays a handful of dots. */
const widest = (length: number): number => Math.min(11, Math.max(6, length / 210));
/** A step's name needs this much room along the row. */
const LABEL = 92;

export interface Cluster {
  group: Group;
  /** Along the way the work goes, and across it. */
  along: number;
  across: number;
  radius: number;
  dots: { id: number; along: number; across: number; tone: "working" | "waiting" | Group["kind"] }[];
}

/** Sunflower packing: the n-th dot from the centre. */
const spot = (n: number, gap: number): [number, number] => {
  const r = gap * Math.sqrt(n + 0.5);
  return [r * Math.cos(n * GOLDEN), r * Math.sin(n * GOLDEN)];
};

const size = (group: Group): number => group.working.length + group.waiting.length + group.over.length;

/**
 * Clusters in a row of `length`, none wider than `breadth` across. The dots of
 * all have one size, so more agents always look like more. `slot`: the least
 * room one takes, for its label.
 */
export function clusters(groups: readonly Group[], length: number, breadth: number, slot = LABEL): { row: Cluster[]; gap: number; deep: number } {
  if (groups.length === 0) return { row: [], gap: 0, deep: 0 };
  const most = Math.max(...groups.map(size), 1);
  const radius = (group: Group, gap: number): number => gap * Math.sqrt(Math.max(size(group), 1));
  const taken = (gap: number): number => groups.reduce((sum, group) => sum + Math.max(2 * radius(group, gap) + 28, slot), 0);
  let gap = Math.min(widest(length), breadth / 2 / Math.sqrt(most));
  while (gap > 0.4 && taken(gap) > length) gap *= 0.97;
  const spare = Math.max(0, length - taken(gap)) / Math.max(1, groups.length);
  /** What they take across: `breadth` or less. */
  const deep = Math.max(...groups.map((group) => 2 * radius(group, gap))) + 12;
  let at = 0;
  const row = groups.map((group) => {
    const r = radius(group, gap);
    const room = Math.max(2 * r + 28, slot) + spare;
    const along = at + room / 2;
    at += room;
    const tones = [...group.working.map((id) => ({ id, tone: "working" as const })), ...group.waiting.map((id) => ({ id, tone: "waiting" as const })), ...group.over.map((id) => ({ id, tone: group.kind }))];
    return {
      group,
      along,
      across: deep / 2,
      radius: r,
      dots: tones.map(({ id, tone }, n) => {
        const [x, y] = spot(n, gap);
        return { id, tone, along: along + x, across: deep / 2 + y };
      }),
    };
  });
  return { row, gap, deep };
}

type Place = (along: number, across: number) => string;

/** The way from one cluster to the next: as wide as the clusters where it leaves and enters, `width` between. */
export function ribbon(a: Cluster, b: Cluster, width: number, at: Place): string {
  const [ra, rb] = [a.radius + 4, b.radius + 4];
  const h = width / 2;
  const [y1, y2] = [Math.max(h, ra * 0.7), Math.max(h, rb * 0.7)];
  const [x1, x2] = [a.along + ra * 0.7, b.along - rb * 0.7];
  const c = a.across;
  const third = (x2 - x1) / 3;
  const [l, r] = [x1 + third, x2 - third];
  const p = (x: number, y: number): string => at(x, c + y);
  return (
    `M${p(x1, -y1)}C${p(x1 + third * 0.5, -h)} ${p(l - third * 0.3, -h)} ${p(l, -h)}L${p(r, -h)}C${p(r + third * 0.3, -h)} ${p(x2 - third * 0.5, -h)} ${p(x2, -y2)}` +
    `L${p(x2, y2)}C${p(x2 - third * 0.5, h)} ${p(r + third * 0.3, h)} ${p(r, h)}L${p(l, h)}C${p(l - third * 0.3, h)} ${p(x1 + third * 0.5, h)} ${p(x1, y1)}Z`
  );
}

/** How wide the way is that `count` went, next to the busiest one. */
export const wayWidth = (count: number, most: number, deep: number): number => Math.max(5, Math.sqrt(count / Math.max(most, 1)) * Math.min(44, deep * 0.45));

/** From a cluster back to an earlier one, over the row. `lift`: how far above the clusters it passes. */
export function wayBack(from: Cluster, to: Cluster, lift: number, at: Place): string {
  const [y1, y2] = [from.across - from.radius - 7, to.across - to.radius - 7];
  const top = Math.min(y1, y2) - lift;
  return `M${at(from.along, y1)}C${at(from.along, top)} ${at(to.along + to.radius * 0.3, top)} ${at(to.along + to.radius * 0.3, y2)}`;
}

/** Calls that went on at the same time get rows of their own, `most` at the most: a long one does not hide the others. */
export function stacked<T extends { start: number; end: number }>(pieces: readonly T[], most: number): { rows: number; at: number[] } {
  const ends: number[] = [];
  const at = pieces.map((piece) => {
    let row = ends.findIndex((end) => end <= piece.start);
    if (row < 0) row = ends.length < most ? ends.length : ends.indexOf(Math.min(...ends));
    ends[row] = Math.max(ends[row] ?? 0, piece.end);
    return row;
  });
  return { rows: Math.max(1, ends.length), at };
}

/** A few round clock times between two moments. */
export function times(from: number, to: number, most: number): number[] {
  const steps = [1, 5, 10, 30, 60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 2 * 86400, 7 * 86400].map((s) => s * 1000);
  const step = steps.find((one) => (to - from) / one <= most) ?? steps.at(-1)!;
  const shift = new Date(from).getTimezoneOffset() * 60_000;
  const marks = [];
  for (let t = Math.ceil((from - shift) / step) * step + shift; t <= to; t += step) marks.push(t);
  return marks;
}
