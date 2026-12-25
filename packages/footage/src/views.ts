/**
 * What the panel draws, worked out from the rows. The swarm: every agent, or
 * the item it works for, is one dot in the step it is at. The calls: one row
 * for each plugin, with the moments it was called. One agent: what called it,
 * its steps, and what it did.
 */
import type { Footage, Row } from "./store.js";

/** What is looked at: one run, or everything of a session, or everything of the last day. */
export interface Scope {
  run?: number;
  session?: number;
  /** Epoch milliseconds: nothing that ended before. */
  since: number;
}

export interface Group {
  name: string;
  kind: "step" | "landed" | "handed" | "failed" | "unfinished";
  /** Row ids of the agents and items, one dot each. */
  working: number[];
  waiting: number[];
  over: number[];
}

export interface Swarm {
  headline: string;
  groups: Group[];
  /** How many went on from group `n` to the next. */
  passed: number[];
  /** Sent back to an earlier step. */
  back: { from: number; to: number; count: number }[];
  river: { from: number; to: number; steps: { name: string; busy: number[] }[] };
  /** How many agents may work at once, when the run says so. */
  places?: number;
  busy: number;
}

export interface Track {
  id: string;
  label: string;
  where: "plugin" | "inside agents";
  calls: number;
  failed: number;
  /** [slice of the time, calls, failed ones] */
  ticks: [number, number, number][];
}

export interface Calls {
  headline: string;
  from: number;
  to: number;
  slices: number;
  tracks: Track[];
}

export interface Piece {
  id?: number;
  name: string;
  start: number;
  end: number;
  tone?: "failed" | "waiting" | "live";
}

export interface One {
  id: number;
  name: string;
  headline: string;
  from: number;
  to: number;
  callers: Piece[];
  steps: Piece[];
  /** Moments it was sent back. */
  back: number[];
  lanes: { name: string; pieces: Piece[]; calls: number; failed: number }[];
}

export interface Card {
  id: number;
  name: string;
  standing: string;
  tone: "working" | "waiting" | "failed" | "landed" | "handed";
  detail: string;
}

export const SLICES = 480;
const RIVER = 96;
const BANDS = 5;
/** Pieces drawn in one lane; the newest win. */
const LANE = 3000;
const FAILED = new Set(["failed", "cut"]);

export const endOf = (row: Pick<Row, "start" | "ms">, now: number): number => (row.ms === null ? now : row.start + row.ms);
const running = (row: Row): boolean => row.outcome === null;
const figure = (n: number): string => n.toLocaleString("en");
const plural = (n: number, one: string, many = `${one}s`): string => `${figure(n)} ${n === 1 ? one : many}`;

export function lasted(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (minutes < 120) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** An item with the agents that worked for it, or an agent of nobody. */
interface Unit {
  id: number;
  name: string;
  item?: Row;
  agents: Row[];
  run?: Row;
}

type Standing =
  | { at: "working"; step: string; since: number }
  | { at: "waiting"; step: string; since: number }
  | { at: "landed" | "handed" | "failed" | "unfinished"; since: number };

const stepName = (agent: Row): string => agent.step ?? agent.plugin ?? "Agents";

function standing(unit: Unit, now: number): Standing {
  const { item, agents, run } = unit;
  const active = agents.findLast(running);
  if (active !== undefined) return { at: "working", step: stepName(active), since: active.start };
  const last = agents.at(-1);
  const since = Math.max(last === undefined ? 0 : endOf(last, now), item === undefined ? 0 : endOf({ start: item.start, ms: item.ms ?? 0 }, now));
  if (item === undefined) return { at: last?.outcome === "ok" ? "landed" : "failed", since };
  if (item.outcome !== null) return { at: item.outcome !== "ok" ? "failed" : item.step === "Handed over" ? "handed" : "landed", since };
  if (run === undefined || !running(run)) return { at: "unfinished", since };
  return { at: "waiting", step: item.step ?? (last === undefined ? "Waiting" : stepName(last)), since };
}

/** The runs, agents and items of a scope, oldest first. */
function whole(footage: Footage, scope: Scope): Row[] {
  if (scope.run !== undefined) return footage.all("SELECT * FROM calls WHERE id = ?1 OR run = ?1 ORDER BY start, id", scope.run).filter((row) => row.kind === "run" || row.kind === "agent" || row.kind === "item");
  const rows = footage.all("SELECT * FROM calls WHERE kind IN ('run', 'agent', 'item') AND start >= ? ORDER BY start, id", scope.since);
  return scope.session === undefined ? rows : rows.filter((row) => row.session === scope.session);
}

/** One unit per item, and per agent that serves no item. */
function unitsOf(rows: readonly Row[]): Unit[] {
  const runs = new Map(rows.filter((row) => row.kind === "run").map((row) => [row.id, row]));
  const units = new Map<number, Unit>();
  const withItems = new Set<number>();
  for (const row of rows) {
    if (row.kind !== "item") continue;
    const run = row.run === null ? undefined : runs.get(row.run);
    units.set(row.id, { id: row.id, name: row.name ?? "item", item: row, agents: [], ...(run !== undefined && { run }) });
    if (row.run !== null) withItems.add(row.run);
  }
  for (const row of rows) {
    if (row.kind !== "agent") continue;
    const of = row.item === null ? undefined : units.get(row.item);
    if (of !== undefined) of.agents.push(row);
    // What serves a whole run (its census, its merges) is seen while it works; it is no result.
    else if (row.run === null || !withItems.has(row.run) || running(row)) units.set(row.id, { id: row.id, name: row.name ?? row.plugin ?? "agent", agents: [row] });
  }
  return [...units.values()];
}

/** The steps in order: as the runs name them, then as they first came up. */
function orderOf(rows: readonly Row[], used: Iterable<string>): string[] {
  const named = rows.filter((row) => row.kind === "run").flatMap((row) => row.step?.split(",") ?? []);
  const seen = new Set(used);
  return [...new Set([...named.filter((step) => seen.has(step)), ...seen])];
}

export function swarm(footage: Footage, scope: Scope, now: number): Swarm {
  const rows = whole(footage, scope);
  const units = unitsOf(rows);
  const stands = units.map((unit) => standing(unit, now));
  const items = units.some((unit) => unit.item !== undefined);
  const agents = rows.filter((row) => row.kind === "agent");
  const steps = orderOf(rows, [...stands.flatMap((one) => ("step" in one ? [one.step] : [])), ...units.flatMap((unit) => (unit.item === undefined ? [] : unit.agents.map(stepName)))]);
  // An item lands from its last step, also where that is an agent for many.
  if (items && stands.some((one) => one.at === "landed") && rows.some((row) => row.kind === "run" && row.step?.split(",").includes("Merge")) && !steps.includes("Merge")) steps.push("Merge");
  const groups: Group[] = steps.map((name) => ({ name, kind: "step", working: [], waiting: [], over: [] }));
  const ends = {
    landed: { name: items ? "Landed" : "Finished", kind: "landed" },
    handed: { name: "Handed over", kind: "handed" },
    unfinished: { name: "Unfinished", kind: "unfinished" },
    failed: { name: items ? "Given up" : "Failed", kind: "failed" },
  } as const;
  for (const [at, end] of Object.entries(ends)) {
    const over = units.filter((_, n) => stands[n]!.at === at).map((unit) => unit.id);
    if (over.length > 0) groups.push({ ...end, working: [], waiting: [], over });
  }
  units.forEach((unit, n) => {
    const one = stands[n]!;
    if (one.at === "working" || one.at === "waiting") groups[steps.indexOf(one.step)]![one.at].push(unit.id);
  });

  const passed = groups.map(() => 0);
  const back = new Map<string, number>();
  const landed = groups.findIndex((group) => group.kind === "landed");
  units.forEach((unit, n) => {
    const path = unit.agents.map((agent) => steps.indexOf(stepName(agent)));
    const one = stands[n]!;
    if (one.at === "waiting") path.push(steps.indexOf(one.step));
    if (one.at === "landed" && landed !== -1) path.push(landed);
    for (let i = 1; i < path.length; i += 1) {
      const [from, to] = [path[i - 1]!, path[i]!];
      if (from < to) for (let gap = from; gap < to; gap += 1) passed[gap]! += 1;
      else if (to < from) back.set(`${from},${to}`, (back.get(`${from},${to}`) ?? 0) + 1);
    }
  });

  const runs = rows.filter((row) => row.kind === "run");
  const live = runs.filter(running);
  const places = (live.length > 0 ? live : runs.slice(-1)).reduce((sum, run) => sum + (run.size ?? 0), 0);
  const busy = agents.filter(running).length;
  return {
    headline: groups.length === 0 && alone(footage, scope) ? "Only the conversation is at work here: Calls shows what it called" : headline(groups, items, runs.length > 0 && live.length === 0),
    groups,
    passed: passed.slice(0, -1),
    back: [...back].map(([key, count]) => ({ from: Number(key.split(",")[0]), to: Number(key.split(",")[1]), count })).toSorted((a, b) => b.count - a.count).slice(0, 4),
    river: river(agents, steps, now),
    ...(places > 0 && { places }),
    busy,
  };
}

/** Whether something was called although no agent was started. */
const alone = (footage: Footage, { session, since }: Scope): boolean =>
  (session === undefined
    ? footage.all("SELECT * FROM calls WHERE kind IN ('tool', 'command', 'file', 'job') AND start >= ? LIMIT 1", since)
    : footage.all("SELECT * FROM calls WHERE session = ? AND kind IN ('tool', 'command', 'file', 'job') LIMIT 1", session)
  ).length > 0;

function headline(groups: readonly Group[], items: boolean, ended: boolean): string {
  const count = (kind: Group["kind"]): number => groups.find((group) => group.kind === kind)?.over.length ?? 0;
  const working = groups.reduce((sum, group) => sum + group.working.length, 0);
  const waiting = groups.reduce((sum, group) => sum + group.waiting.length, 0);
  const worst = groups.toSorted((a, b) => b.waiting.length - a.waiting.length)[0];
  if (worst === undefined) return "No agent has run here yet";
  if (worst.waiting.length >= 3 && worst.waiting.length > worst.working.length) return `${worst.name} holds everyone up: ${figure(worst.working.length)} working, ${figure(worst.waiting.length)} waiting`;
  if (working + waiting > 0) return `${plural(working, "agent")} working${waiting > 0 ? `, ${figure(waiting)} waiting` : ""}`;
  const parts = [
    [count("landed"), items ? "landed" : "finished"],
    [count("handed"), "handed over"],
    [count("failed"), items ? "given up" : "failed"],
    [count("unfinished"), "unfinished"],
  ].filter(([n]) => Number(n) > 0).map(([n, what]) => `${figure(Number(n))} ${what}`);
  return `${ended ? "The run is over" : "Nobody is working"}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`;
}

/** How many agents worked in each step, over the time. */
function river(agents: readonly Row[], steps: readonly string[], now: number): Swarm["river"] {
  if (agents.length === 0) return { from: now, to: now, steps: [] };
  const from = agents.reduce((least, agent) => Math.min(least, agent.start), Infinity);
  const to = agents.some(running) ? now : agents.reduce((most, agent) => Math.max(most, endOf(agent, now)), 0);
  const slice = Math.max(1, (to - from) / RIVER);
  const busy = new Map<string, number[]>();
  for (const agent of agents) {
    const name = stepName(agent);
    let line = busy.get(name);
    if (line === undefined) busy.set(name, (line = Array.from({ length: RIVER }, () => 0)));
    const [a, b] = [agent.start - from, endOf(agent, now) - from];
    for (let n = Math.floor(a / slice); n < RIVER && n * slice < b; n += 1) line[n]! += (Math.min(b, (n + 1) * slice) - Math.max(a, n * slice)) / slice;
  }
  // Bands too thin to tell apart are one.
  const share = (name: string): number => busy.get(name)!.reduce((sum, value) => sum + value, 0);
  const thin = [...busy.keys()].toSorted((a, b) => share(b) - share(a)).slice(BANDS);
  if (thin.length > 1) {
    busy.set("Other", thin.reduce((sum, name) => sum.map((value, n) => value + busy.get(name)![n]!), Array.from({ length: RIVER }, () => 0)));
    for (const name of thin) busy.delete(name);
  }
  const order = [...new Set([...steps, ...busy.keys()])].filter((name) => busy.has(name));
  return { from, to, steps: order.map((name) => ({ name, busy: busy.get(name)!.map((value) => Math.round(value * 100) / 100) })) };
}

const FIXED: Record<string, Pick<Track, "id" | "label" | "where">> = {
  command: { id: "command", label: "Commands", where: "inside agents" },
  file: { id: "file", label: "File changes", where: "inside agents" },
  job: { id: "job", label: "molq jobs", where: "inside agents" },
};

/** `installed`: the plugins whose tools an agent could call, so that those nobody called show too. */
export function calls(footage: Footage, scope: Scope, now: number, installed: readonly string[]): Calls {
  const run = scope.run === undefined ? undefined : footage.get(scope.run);
  // A run's calls are its agents' and what its conversation called meanwhile, the call that started it included.
  const opened = run?.parent == null ? undefined : footage.get(run.parent);
  const [where, values] = run !== undefined
    ? run.session === null
      ? ["agent IN (SELECT id FROM calls WHERE run = ?) AND kind IN ('tool', 'command', 'file', 'job')", [run.id]]
      : ["session = ? AND start BETWEEN ? AND ? AND kind IN ('tool', 'command', 'file', 'job')", [run.session, opened?.kind === "tool" ? opened.start : run.start, endOf(run, now)]]
    : scope.session !== undefined
      ? ["session = ? AND start >= ? AND kind IN ('tool', 'command', 'file', 'job')", [scope.session, scope.since]]
      : ["start >= ? AND kind IN ('tool', 'command', 'file', 'job')", [scope.since]];
  const span = footage.all(`SELECT min(start) AS start, max(start) AS ms FROM calls WHERE ${where}`, ...values)[0]!;
  const from = run?.start ?? span.start ?? now;
  const to = Math.max(from + 1, run === undefined ? now : endOf(run, now), span.ms ?? 0);
  const slice = (to - from) / SLICES;
  const counted = footage.all(
    `SELECT kind, CASE kind WHEN 'tool' THEN plugin END AS plugin, min(${SLICES - 1}, max(0, CAST((start - ${from}) / ${slice} AS INTEGER))) AS id, count(*) AS size, sum(outcome IN ('failed', 'cut')) AS ms FROM calls WHERE ${where} GROUP BY 1, 2, 3`,
    ...values,
  );
  const tracks = new Map<string, Track>(Object.values(FIXED).map((fixed) => [fixed.id, { ...fixed, calls: 0, failed: 0, ticks: [] }]));
  for (const row of counted) {
    const id = row.kind === "tool" ? `tool:${row.plugin ?? "other"}` : row.kind;
    let track = tracks.get(id);
    if (track === undefined) tracks.set(id, (track = { id, label: row.plugin ?? "other", where: "plugin", calls: 0, failed: 0, ticks: [] }));
    track.calls += row.size!;
    track.failed += row.ms ?? 0;
    track.ticks.push([row.id, row.size!, row.ms ?? 0]);
  }
  for (const plugin of installed) if (!tracks.has(`tool:${plugin}`)) tracks.set(`tool:${plugin}`, { id: `tool:${plugin}`, label: plugin, where: "plugin", calls: 0, failed: 0, ticks: [] });
  const list = [...tracks.values()];
  const plugins = list.filter((track) => track.where === "plugin").toSorted((a, b) => b.calls - a.calls || a.label.localeCompare(b.label));
  const all = [...list.filter((track) => track.where !== "plugin"), ...plugins];
  const total = all.reduce((sum, track) => sum + track.calls, 0);
  const failed = all.reduce((sum, track) => sum + track.failed, 0);
  const unused = plugins.filter((track) => track.calls === 0).length;
  const said = total === 0 ? "Nothing was called yet" : `${plural(total, "call")}, ${failed === 0 ? "none failed" : `${figure(failed)} failed`}`;
  return { headline: `${said}${unused > 0 && total > 0 ? `. ${plural(unused, "plugin was", "plugins were")} never used` : ""}`, from, to, slices: SLICES, tracks: all };
}

const LANES = [["Agents", "agent"], ["Tools", "tool"], ["Commands", "command"], ["File changes", "file"], ["molq jobs", "job"]] as const;

/** An item, an agent or a session, by row id. */
function unitOf(footage: Footage, id: number): Unit | undefined {
  const row = footage.get(id);
  if (row === undefined || !["item", "agent", "session"].includes(row.kind)) return undefined;
  if (row.kind === "agent" && row.item !== null) return unitOf(footage, row.item);
  const run = row.run === null ? undefined : footage.get(row.run);
  const agents = row.kind === "item" ? footage.all("SELECT * FROM calls WHERE item = ? AND kind = 'agent' ORDER BY start, id", id) : [row];
  return { id, name: row.name ?? row.plugin ?? (row.kind === "session" ? "Conversation" : "agent"), ...(row.kind === "item" && { item: row }), agents, ...(run !== undefined && { run }) };
}

const sentBack = (unit: Unit, order: readonly string[]): number[] =>
  unit.agents.flatMap((agent, n) => (n > 0 && order.indexOf(stepName(agent)) < order.indexOf(stepName(unit.agents[n - 1]!)) ? [agent.start] : []));

const orderFor = (unit: Unit): string[] => [...new Set([...(unit.run?.step?.split(",") ?? []), ...unit.agents.map(stepName)])];

export function card(footage: Footage, id: number, now: number): Card | undefined {
  const unit = unitOf(footage, id);
  if (unit === undefined) return undefined;
  const one = standing(unit, now);
  const back = sentBack(unit, orderFor(unit)).length;
  const last = unit.agents.at(-1);
  const for_ = lasted(now - one.since);
  const words = { working: `working ${for_}`, waiting: `waiting ${for_}`, landed: unit.item === undefined ? "finished" : "landed", handed: "handed over", failed: unit.item === undefined ? "failed" : "given up", unfinished: "unfinished" };
  const parts = [
    ...("step" in one ? [one.at === "waiting" ? `for ${one.step}` : one.step] : []),
    ...(back > 0 ? [back === 1 ? "sent back once" : `sent back ${back} times`] : []),
    ...(one.at === "waiting" && last !== undefined ? [`last step: ${stepName(last)}`] : []),
  ];
  return { id: unit.id, name: unit.name, standing: words[one.at], tone: one.at === "unfinished" ? "waiting" : one.at, detail: parts.join(", ") };
}

export function one(footage: Footage, id: number, now: number): One | undefined {
  const unit = unitOf(footage, id);
  if (unit === undefined) return undefined;
  const { agents, item, run } = unit;
  const stand = standing(unit, now);
  const session = agents[0]?.kind === "session";
  const ids = agents.map((agent) => agent.id);
  const lanes: One["lanes"] = [];
  let latest = 0;
  if (ids.length > 0) {
    const among = ids.join(",");
    for (const [name, kind] of LANES) {
      const [count] = footage.all(`SELECT count(*) AS size, sum(outcome IN ('failed', 'cut')) AS ms FROM calls WHERE ${kind === "agent" ? "parent" : "agent"} IN (${among}) AND kind = ?`, kind);
      if ((count?.size ?? 0) === 0) continue;
      const rows = footage.all(`SELECT * FROM calls WHERE ${kind === "agent" ? "parent" : "agent"} IN (${among}) AND kind = ? ORDER BY start DESC LIMIT ${LANE}`, kind).reverse();
      lanes.push({ name, calls: count!.size!, failed: count!.ms ?? 0, pieces: rows.map((row) => pieceOf(row, now)) });
      latest = Math.max(latest, ...rows.map((row) => endOf(row, now)));
    }
  }
  const first = agents[0]?.start ?? item?.start ?? now;
  const over = stand.at !== "working" && stand.at !== "waiting";
  const to = Math.max(first + 1000, session ? latest : over ? Math.max(stand.since, latest) : now);
  const steps: Piece[] = [];
  let at = first;
  if (!session) {
    for (const agent of agents) {
      if (agent.start - at > (to - first) / 200) steps.push({ name: "waiting", start: at, end: agent.start, tone: "waiting" });
      const fix = agent.name?.startsWith("repair-") === true;
      steps.push({ ...pieceOf(agent, now), name: fix ? "fix" : stepName(agent).toLowerCase() });
      at = Math.max(at, endOf(agent, now));
    }
    if (stand.at === "waiting") steps.push({ name: `waiting for ${stand.step.toLowerCase()}, ${lasted(to - at)}`, start: at, end: to, tone: "waiting" });
  }
  const back = sentBack(unit, orderFor(unit));
  const worked = agents.reduce((sum, agent) => sum + endOf(agent, now) - agent.start, 0);
  const words = session
    ? `${plural(lanes.reduce((sum, lane) => sum + lane.calls, 0), "call")}`
    : stand.at === "waiting"
      ? `${lasted(worked)} of work, now ${lasted(now - stand.since)} waiting for ${stand.step.toLowerCase()}`
      : stand.at === "working"
        ? `${stand.step.toLowerCase()} for ${lasted(now - stand.since)}`
        : `${{ landed: item === undefined ? "finished" : "landed", handed: "handed over", failed: item === undefined ? "failed" : "given up", unfinished: "unfinished" }[stand.at]} after ${lasted(worked)} of work`;
  return { id: unit.id, name: unit.name, headline: `${unit.name}: ${words}`, from: first, to, callers: callersOf(footage, item ?? agents[0]!, run, first, to), steps, back, lanes };
}

function pieceOf(row: Row, now: number): Piece {
  const name = row.kind === "tool" || row.kind === "agent" ? (row.name ?? row.plugin ?? row.kind) : (row.name ?? row.kind);
  return { id: row.id, name, start: row.start, end: endOf(row, now), ...(FAILED.has(row.outcome ?? "") ? { tone: "failed" as const } : running(row) ? { tone: "live" as const } : {}) };
}

/** The chain above it, the conversation first. */
function callersOf(footage: Footage, row: Row, run: Row | undefined, from: number, to: number): Piece[] {
  const chain: Piece[] = [];
  const seen = new Set([row.id]);
  let next = row.parent ?? run?.id ?? row.session;
  while (next !== null && next !== undefined && !seen.has(next) && chain.length < 8) {
    seen.add(next);
    const above = footage.get(next);
    if (above === undefined) break;
    const name = above.kind === "session" ? "Conversation" : above.kind === "run" ? `Run ${above.name ?? ""}`.trim() : above.kind === "tool" ? `${above.name}, plugin ${above.plugin}` : (above.name ?? above.kind);
    chain.unshift({ ...(above.kind === "agent" || above.kind === "session" ? { id: above.id } : {}), name, start: from, end: to });
    next = above.kind === "session" ? null : (above.parent ?? above.agent ?? above.session);
  }
  return chain;
}

export interface Choice {
  id: number;
  name: string;
  standing: string;
}

/** Who can be looked at one by one: the busy ones first, then the latest. */
export function units(footage: Footage, scope: Scope, now: number, most = 300): Choice[] {
  const rank = { working: 0, waiting: 1 } as Record<string, number>;
  return unitsOf(whole(footage, scope))
    .map((unit) => ({ unit, stand: standing(unit, now) }))
    .toSorted((a, b) => (rank[a.stand.at] ?? 2) - (rank[b.stand.at] ?? 2) || b.stand.since - a.stand.since)
    .slice(0, most)
    .map(({ unit, stand }) => ({ id: unit.id, name: unit.name, standing: stand.at }));
}
