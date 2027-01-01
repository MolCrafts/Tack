// Where the marks of the swarm stand and what the dependency graph shows, as plain numbers. Drawn by swarm.jsx and sheet.jsx.
import { citationLayers } from "../../../scripts/plugin-viewers/graph.ts";
import type { SwarmItem, SwarmTone } from "./model.ts";

export type Mark = Pick<SwarmItem, "slug" | "tone" | "after" | "movedAt"> & { stage: string };
export interface Dot<T extends Mark = Mark> {
  item: T;
  x: number;
  y: number;
}

/** What does not get on by itself comes first, what is finished last. */
export const ATTENTION: readonly SwarmTone[] = ["blocked", "deciding", "working", "waiting", "merged"];
export const byAttention = <T extends Pick<Mark, "tone">>(items: readonly T[]): T[] =>
  items.toSorted((a, b) => ATTENTION.indexOf(a.tone) - ATTENTION.indexOf(b.tone));

/** One state, one shape, for who cannot tell the colours apart: a ring waits, a triangle is being decided, a cross is blocked, a dot works or is merged. */
export function markPath(tone: SwarmTone, x: number, y: number, size: number): string {
  const r = size / 2;
  const at = (dx: number, dy: number) => `${(x + dx).toFixed(1)} ${(y + dy).toFixed(1)}`;
  if (tone === "waiting") {
    const [ring, across] = [(r * 0.76).toFixed(1), (r * 1.52).toFixed(1)];
    return `M${at(-r * 0.76, 0)}a${ring} ${ring} 0 1 0 ${across} 0a${ring} ${ring} 0 1 0 -${across} 0`;
  }
  if (tone === "deciding") return `M${at(0, -r * 1.3)}L${at(r * 1.25, r * 0.9)}L${at(-r * 1.25, r * 0.9)}Z`;
  if (tone === "blocked") return `M${at(-r * 0.9, -r * 0.9)}L${at(r * 0.9, r * 0.9)}M${at(r * 0.9, -r * 0.9)}L${at(-r * 0.9, r * 0.9)}`;
  return `M${at(0, 0)}h0`;
}
export const markWidth = (tone: SwarmTone, size: number): number => (tone === "working" || tone === "merged" ? size : Math.max(1.4, size * 0.3));

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const EDGE = 8;
/** A frame is given up for one whose marks would be this much larger. */
const ROOMIER = 1.25;
/** Below this much width for a stage, in rem, their names no longer fit beside each other, and the run flows down. */
const NARROWEST = 5;
/** Beside a circle in a run that flows down, in rem: its name, or the way back. */
const BESIDE = 4.5;
const LARGEST_UNIT = 14;
/** The marks of a run that flows down get no closer than this, or they could not be told apart: then its page scrolls. */
const DOWN_UNIT = 2.8;
/** The least height of a run that flows to the right. */
const LEAST_HEIGHT = 210;

/** How small a circle gets, the rim around its marks, and the room between two circles. */
interface Spacing {
  least: number;
  halo: number;
  gap: number;
}

/** Where the circles stand along the way of the run, to the right or down, and how far apart their marks are. */
export interface Frame extends Spacing {
  key: string;
  down: boolean;
  unit: number;
  length: number;
  along: readonly number[];
  /** The middle of every circle, across the way. */
  middle: number;
}

/** Above this count a stage switches from individual dots to a proportional status ring. */
export const AGGREGATE_AT = 28;
/** Effective visual count so a huge stage stays prominent without crushing small stages. */
const visualCount = (count: number) => (count <= AGGREGATE_AT ? count : AGGREGATE_AT + Math.log2(count - AGGREGATE_AT + 1) * 5);
const radius = (count: number, unit: number, { least, halo }: Spacing) => Math.max(least, Math.sqrt(visualCount(count)) * unit) + halo;
const flowsDown = (stages: number, width: number, rem: number) => width < NARROWEST * rem * stages;
/** Two lines of text stand beside a circle of a run that flows down, however small it is. */
const spacing = (down: boolean, width: number, rem: number): Spacing => (down ? { least: Math.max(10, 0.9375 * rem - 6), halo: 4, gap: 14 } : { least: 20, halo: 7, gap: Math.max(20, width * 0.026) });
const needed = (counts: readonly number[], unit: number, room: Spacing) => counts.reduce((sum, count) => sum + 2 * radius(count, unit, room), 2 * EDGE + room.gap * (counts.length - 1));
const largestDown = (width: number, rem: number, { least, halo }: Spacing) => Math.max(least + halo, width / 2 - BESIDE * rem);
/** The largest unit up to `most` at which every circle is within `largest` across and all of them within `length` along the way. */
function unitFor(counts: readonly number[], room: Spacing, largest: number, length = Infinity, most = LARGEST_UNIT): number {
  let unit = most;
  while (unit > 0.5 && (needed(counts, unit, room) > length || counts.some((count) => radius(count, unit, room) > largest))) unit -= 0.1;
  return unit;
}

/** The height the run takes at least at this width; with less of it, the page scrolls. */
export function leastHeight(counts: readonly number[], width: number, rem: number): number {
  if (!flowsDown(counts.length, width, rem)) return LEAST_HEIGHT;
  const room = spacing(true, width, rem);
  return Math.ceil(needed(counts, unitFor(counts, room, largestDown(width, rem, room), Infinity, DOWN_UNIT), room));
}

function fits(counts: readonly number[], { unit, along, length, ...room }: Frame, largest: number): boolean {
  const rs = counts.map((count) => radius(count, unit, room));
  return rs.every((r, i) => r <= largest && along[i]! - r >= 0 && along[i]! + r <= length && (i === 0 || along[i]! - r > along[i - 1]! + rs[i - 1]!));
}

/**
 * The circles share the way, which is the width or, where the run flows down, the height, by their size, so the marks
 * are as large as the room allows. `held` stays while it does, so that nothing jumps when an item moves on.
 */
export function layFrame(counts: readonly number[], width: number, height: number, rem: number, held?: Frame): Frame {
  const down = flowsDown(counts.length, width, rem);
  const room = spacing(down, width, rem);
  const length = down ? Math.max(height, leastHeight(counts, width, rem)) : width;
  const largest = down ? largestDown(width, rem, room) : Math.max(room.least + room.halo, (height - 5.5 * rem) / 2);
  const unit = unitFor(counts, room, largest, length);
  const key = [down, width, length, height, rem].join(" ");
  if (held?.key === key && unit < held.unit * ROOMIER && fits(counts, held, largest)) return held;
  const apart = room.gap + (counts.length > 1 ? (length - needed(counts, unit, room)) / (counts.length - 1) : 0);
  const along = counts.map((count, i) => EDGE + counts.slice(0, i).reduce((sum, one) => sum + 2 * radius(one, unit, room) + apart, 0) + radius(count, unit, room));
  // To the right, the names stand under the circles.
  return { key, down, unit, length, along, middle: down ? width / 2 : Math.round((height - 0.875 * rem) / 2), ...room };
}

export const markSize = (unit: number): number => Math.max(Math.min(4.5, unit * 1.5), Math.min(11, unit * 0.86));

/** Further back in a stage is further out: newcomers join at the rim, and what does not get on is always there. Above AGGREGATE_AT, a stage is drawn as a proportional ring instead of individual dots. */
export function clustersOf<T extends Mark, S extends { items: readonly T[] }>(stages: readonly S[], { down, unit, along, middle, ...room }: Frame): (S & { x: number; y: number; r: number; aggregate: boolean; dots: Dot<T>[] })[] {
  return stages.map((stage, i) => {
    const { items } = stage;
    const [x, y] = down ? [middle, along[i]!] : [along[i]!, middle];
    const r = radius(items.length, unit, room);
    const aggregate = items.length > AGGREGATE_AT;
    if (aggregate) return { ...stage, x, y, r, aggregate, dots: [] };
    const apart = Math.min((r - room.halo - markSize(unit) / 2) / Math.sqrt(Math.max(1, items.length)), unit);
    const outward = byAttention(items.toSorted((a, b) => b.movedAt.localeCompare(a.movedAt) || b.slug.localeCompare(a.slug))).reverse();
    const dots = outward.map((item, k) => {
      const [out, angle] = [items.length === 1 ? 0 : Math.sqrt(k + 0.5) * apart, k * GOLDEN_ANGLE];
      return { item, x: x + out * Math.cos(angle), y: y + out * Math.sin(angle) };
    });
    return { ...stage, x, y, r, aggregate, dots };
  });
}

/** The items that are at another stage than before, with where they were and are. */
export function moved(before: readonly Dot[], now: readonly Dot[]): { slug: string; from: Dot; to: Dot }[] {
  const old = new Map(before.map((dot) => [dot.item.slug, dot]));
  return now.flatMap((to) => {
    const from = old.get(to.item.slug);
    return from !== undefined && from.item.stage !== to.item.stage ? [{ slug: to.item.slug, from, to }] : [];
  });
}

const MOST_NODES = 24;

export interface DependencyGraph<T extends Mark = Mark> {
  nodes: { item: T; column: number; row: number }[];
  /** `from` has to be merged before `to` can begin. */
  edges: { from: string; to: string }[];
  /** Items with prerequisites that are not drawn. */
  left: number;
}

/** The open items that come after others, and those others; what does not get on first. */
export function dependencyGraph<T extends Mark>(items: readonly T[]): DependencyGraph<T> {
  const bySlug = new Map(items.map((item) => [item.slug, item]));
  const needs = (item: T) => item.after.filter((slug) => bySlug.has(slug));
  const open = byAttention(items.filter((item) => item.tone !== "merged" && needs(item).length > 0));
  const drawn = new Set<string>();
  let left = 0;
  for (const item of open) {
    const more = [item.slug, ...needs(item)].filter((slug) => !drawn.has(slug));
    if (drawn.size + more.length > MOST_NODES) left += 1;
    else for (const slug of more) drawn.add(slug);
  }
  const { ranks, links } = citationLayers(
    [...drawn],
    [...drawn].flatMap((slug) => needs(bySlug.get(slug)!).filter((one) => drawn.has(one)).map((one) => ({ from: slug, to: one }))),
  );
  const rows = new Map<string, number>();
  const free = new Map<number, number>();
  const column = (slug: string) => ranks.get(slug) ?? 0;
  const beside = (slug: string) => Math.min(...links.filter(({ from }) => from === slug).map(({ to }) => rows.get(to)!));
  // Column by column, in the order of the rows they come from, so that the lines do not cross where they need not.
  const columns = Map.groupBy([...drawn].toSorted((a, b) => column(a) - column(b)), column);
  for (const [index, slugs] of columns) {
    for (const [slug, wanted] of slugs.map((one) => [one, index === 0 ? 0 : beside(one)] as const).toSorted((a, b) => a[1] - b[1])) {
      const row = Math.max(free.get(index) ?? 0, wanted);
      free.set(index, row + 1);
      rows.set(slug, row);
    }
  }
  return {
    nodes: [...rows].map(([slug, row]) => ({ item: bySlug.get(slug)!, column: column(slug), row })),
    edges: links.map(({ from, to }) => ({ from: to, to: from })),
    left,
  };
}
