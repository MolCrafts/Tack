// Where the marks of the swarm stand and what the dependency graph shows, as plain numbers. Drawn by swarm.jsx and sheet.jsx.
import { citationLayers } from "../../../scripts/plugin-viewers/graph.ts";
import type { SwarmItem, SwarmTone } from "./model.ts";

export type Mark = Pick<SwarmItem, "slug" | "tone" | "after" | "movedAt"> & { stage: string };
export interface Dot<T extends Mark = Mark> {
  item: T;
  x: number;
  y: number;
}

/** What needs a person comes first, what is finished last. */
export const ATTENTION: readonly SwarmTone[] = ["needs-user", "blocked", "working", "waiting", "merged"];
export const byAttention = <T extends Pick<Mark, "tone">>(items: readonly T[]): T[] =>
  items.toSorted((a, b) => ATTENTION.indexOf(a.tone) - ATTENTION.indexOf(b.tone));

/** One state, one shape, for who cannot tell the colours apart: a ring waits, a triangle needs you, a cross is blocked, a dot works or is merged. */
export function markPath(tone: SwarmTone, x: number, y: number, size: number): string {
  const r = size / 2;
  const at = (dx: number, dy: number) => `${(x + dx).toFixed(1)} ${(y + dy).toFixed(1)}`;
  if (tone === "waiting") {
    const [ring, across] = [(r * 0.76).toFixed(1), (r * 1.52).toFixed(1)];
    return `M${at(-r * 0.76, 0)}a${ring} ${ring} 0 1 0 ${across} 0a${ring} ${ring} 0 1 0 -${across} 0`;
  }
  if (tone === "needs-user") return `M${at(0, -r * 1.3)}L${at(r * 1.25, r * 0.9)}L${at(-r * 1.25, r * 0.9)}Z`;
  if (tone === "blocked") return `M${at(-r * 0.9, -r * 0.9)}L${at(r * 0.9, r * 0.9)}M${at(r * 0.9, -r * 0.9)}L${at(-r * 0.9, r * 0.9)}`;
  return `M${at(0, 0)}h0`;
}
export const markWidth = (tone: SwarmTone, size: number): number => (tone === "working" || tone === "merged" ? size : Math.max(1.4, size * 0.3));

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
const HALO = 7;
const LEAST = 20;
const EDGE = 8;
/** A frame is given up for one whose marks would be this much larger. */
const ROOMIER = 1.25;
/** Below this much width for a stage, in rem, their names no longer fit beside each other, and the run flows down. */
const NARROWEST = 5;
/** Beside a circle in a run that flows down, in rem: its name, or the way back. */
const BESIDE = 4.5;
const DOWN_UNIT = 6;
const DOWN_GAP = 14;

/** Where the circles stand along the way of the run, to the right or down, and how far apart their marks are. */
export interface Frame {
  key: string;
  down: boolean;
  unit: number;
  length: number;
  along: readonly number[];
  /** The middle of every circle, across the way. */
  middle: number;
}

const radius = (count: number, unit: number) => Math.max(LEAST, Math.sqrt(count) * unit) + HALO;

function fits(counts: readonly number[], { unit, along, length }: Frame, largest: number): boolean {
  const rs = counts.map((count) => radius(count, unit));
  return rs.every((r, i) => r <= largest && along[i]! - r >= 0 && along[i]! + r <= length && (i === 0 || along[i]! - r > along[i - 1]! + rs[i - 1]!));
}

/**
 * To the right the circles share the width by their size, so the marks are as large as the room allows; down they take
 * the length they need. `held` stays while it does, so that nothing jumps when an item moves on.
 */
export function layFrame(counts: readonly number[], width: number, height: number, rem: number, held?: Frame): Frame {
  const down = width < NARROWEST * rem * counts.length;
  const gap = down ? DOWN_GAP : Math.max(20, width * 0.026);
  const largest = Math.max(LEAST + HALO, down ? width / 2 - BESIDE * rem : (height - 5.5 * rem) / 2);
  const needed = (unit: number) => counts.reduce((sum, count) => sum + 2 * radius(count, unit), 2 * EDGE + gap * (counts.length - 1));
  let unit = down ? DOWN_UNIT : 14;
  while (unit > 0.5 && ((!down && needed(unit) > width) || counts.some((count) => radius(count, unit) > largest))) unit -= 0.1;
  const key = [down, width, down ? "" : height, rem].join(" ");
  if (held?.key === key && unit < held.unit * ROOMIER && fits(counts, held, largest)) return held;
  const length = down ? needed(unit) : width;
  const apart = gap + (counts.length > 1 ? (length - needed(unit)) / (counts.length - 1) : 0);
  const along = counts.map((count, i) => EDGE + counts.slice(0, i).reduce((sum, one) => sum + 2 * radius(one, unit) + apart, 0) + radius(count, unit));
  // To the right, the names stand under the circles.
  return { key, down, unit, length, along, middle: down ? width / 2 : Math.round((height - 0.875 * rem) / 2) };
}

export const markSize = (unit: number): number => Math.max(Math.min(4.5, unit * 1.5), Math.min(11, unit * 0.86));

/** Further back in a stage is further out: newcomers join at the rim, and what needs somebody is always there. */
export function clustersOf<T extends Mark, S extends { items: readonly T[] }>(stages: readonly S[], { down, unit, along, middle }: Frame): (S & { x: number; y: number; r: number; dots: Dot<T>[] })[] {
  return stages.map((stage, i) => {
    const { items } = stage;
    const [x, y] = down ? [middle, along[i]!] : [along[i]!, middle];
    const r = radius(items.length, unit);
    const apart = Math.min((r - HALO - markSize(unit) / 2) / Math.sqrt(Math.max(1, items.length)), unit);
    const outward = byAttention(items.toSorted((a, b) => b.movedAt.localeCompare(a.movedAt) || b.slug.localeCompare(a.slug))).reverse();
    const dots = outward.map((item, k) => {
      const [out, angle] = [items.length === 1 ? 0 : Math.sqrt(k + 0.5) * apart, k * GOLDEN_ANGLE];
      return { item, x: x + out * Math.cos(angle), y: y + out * Math.sin(angle) };
    });
    return { ...stage, x, y, r, dots };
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

/** The open items that come after others, and those others; what needs somebody first. */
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
