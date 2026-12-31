/**
 * Items as work items of a project in Plane (https://plane.so): the
 * project's states are the columns of its board. The leases need a git
 * repository that everybody can push to, as a rule the project's own.
 *
 * What is in a state of the group `backlog` is an idea: it is taken once a
 * person moves it to Todo.
 */
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Backlog, Place } from "./backlog.js";
import { type Card, type Content, facts, leased, named, packed, titled, type Tracker, unpacked, type Written } from "./leased.js";
import { type Git, gitIn, Leases, paced } from "./leases.js";

export interface PlaneOptions {
  /** https://plane.example.org */
  url: string;
  workspace: string;
  /** The project's identifier, the letters before the number of its work items. */
  project: string;
  /** Creates the project under this name when there is none. */
  create?: string;
  /** The git repository for the leases, as a URL to push to. */
  repo: string;
  /** The file that has the API key: unlike an environment variable, the agents do not inherit it. */
  key_file?: string;
  /** Without a file, the environment variable that has it (PLANE_API_KEY). */
  key_env?: string;
}

export interface World {
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "error" }): Promise<{ status: number; text(): Promise<string> }>;
  git: Git;
  key: string | undefined;
  /** Between two requests: a key has 60 a minute unless the server says otherwise. */
  pauseMs: number;
  /** After the server said that these were too many. */
  crowdedMs: number;
  now(): number;
}

interface WorkItem {
  id: string;
  sequence_id: number;
  name: string;
  description_html: string | null;
  state: string | null;
  assignees: string[];
  updated_at: string;
  external_id: string | null;
  external_source: string | null;
}
interface State {
  id: string;
  name: string;
  group: string;
}
interface Page<T> {
  results: T[];
  next_cursor: string;
  next_page_results: boolean;
}
type PlaneCard = Card & { html: string };

/** The mark on the board, not a name: WiSE's AutoDev reads and writes the same one, so that no item is done twice. */
const SOURCE = "autodev";
/** The state for each column; those Plane does not start a project with are created. */
const STATES: Record<Written, { name: string; group: string; color: string }> = {
  open: { name: "Todo", group: "unstarted", color: "#60646C" },
  claimed: { name: "In Progress", group: "started", color: "#F59E0B" },
  handed_over: { name: "Needs a person", group: "started", color: "#5E6AD2" },
  blocked: { name: "Blocked", group: "started", color: "#E5484D" },
  merged: { name: "Merged", group: "started", color: "#8FC99A" },
  done: { name: "Done", group: "completed", color: "#46A758" },
};
/** What a state that people added counts as, by the group Plane has it in; the others are ideas. */
const GROUPS: Record<string, Written> = { unstarted: "open", started: "claimed", completed: "done", cancelled: "done" };

const SIGNS: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'", nbsp: " ", amp: "&" };
const plain = (html: string) => html.replace(/&(lt|gt|quot|#39|#x27|nbsp|amp);/g, (_, name: string) => SIGNS[name]!);
const fact = (name: string, value: string) => `<p><strong>${name}</strong>: ${value}</p>`;
/** The item a card keeps, also as Plane's editor writes it; a block of code a person wrote has no `acceptance`. */
const KEPT = /(?:<pre[^>]*>\s*)?<code[^>]*>\s*(\{[^<]*\bacceptance\b[^<]*\})\s*<\/code>(?:\s*<\/pre>)?/;
/** What is said already, with what the item builds on and the item itself anew. */
const body = (html: string, { item, depends }: Content): string =>
  `${html.replace(KEPT, "").replace(/<p[^>]*><strong>Depends on<\/strong>:[\s\S]*?<\/p>/, "")}${depends && fact("Depends on", depends)}<pre><code>${packed(item)}</code></pre>`;

export async function plane(options: PlaneOptions, place: Place, world: World = real(options, place)): Promise<Backlog> {
  const { url, workspace, create, repo } = options;
  for (const name of ["url", "workspace", "project", "repo"] as const) if (!options[name]) throw new Error(`spur: the plane backlog needs ${name}, as {"kind":"plane","url":"https://plane.example.org","workspace":"team","project":"ENG","repo":"<git URL everybody can push to>"}`);
  const { key } = world;
  if (!key) throw new Error("spur: the plane backlog needs an API key (Plane: profile settings, API tokens), in the file that backlog.key_file names or in the environment variable of backlog.key_env (PLANE_API_KEY)");
  const turn = paced(world.pauseMs);
  const root = `${url.replace(/\/+$/, "")}/api/v1`;

  /** `other`: a status besides success that is an answer as well. */
  const api = <T>(method: "GET" | "POST" | "PATCH", path: string, payload?: object, other?: number): Promise<T> =>
    turn(async () => {
      for (let i = 0; ; i++) {
        // A redirect would take the key elsewhere.
        const answer = await world.fetch(`${root}/${path}`, { method, headers: { "x-api-key": key, "content-type": "application/json" }, signal: AbortSignal.any([place.signal, AbortSignal.timeout(60_000)]), redirect: "error", ...(payload && { body: JSON.stringify(payload) }) });
        const text = await answer.text();
        if (answer.status < 300 || answer.status === other) return JSON.parse(text) as T;
        if (answer.status !== 429 || i === 5) throw new Error(`plane: ${method} ${path}: HTTP ${answer.status} ${text.slice(0, 300)}`);
        await sleep(world.crowdedMs, undefined, { signal: place.signal });
      }
    });
  /** Page by page, as long as `more` says so. */
  const all = async <T>(path: string, more: (last: T) => boolean = () => true): Promise<T[]> => {
    const out: T[] = [];
    for (let cursor = ""; ; ) {
      const page = await api<Page<T>>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=500${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      out.push(...page.results);
      if (!page.next_page_results || !more(out.at(-1)!)) return out;
      cursor = page.next_cursor;
    }
  };

  const me = await api<{ id: string; display_name: string }>("GET", "users/me/");
  const home = `workspaces/${encodeURIComponent(workspace)}/projects/`;
  const wanted = options.project.toUpperCase();
  let project = (await all<{ id: string; identifier: string }>(home)).find((one) => one.identifier.toUpperCase() === wanted);
  if (project === undefined) {
    if (!create) throw new Error(`spur: ${workspace} has no project ${wanted} that this key can see; to create it, give backlog.create its name`);
    project = await api<{ id: string; identifier: string }>("POST", home, { name: create, identifier: wanted });
  }
  const at = `${home}${project.id}/`;

  const states = await all<State>(`${at}states/`);
  const columns = new Map<string | null, Written>(states.flatMap(({ id, group }) => (GROUPS[group] === undefined ? [] : [[id, GROUPS[group]]])));
  const stateOf = {} as Record<Written, string>;
  for (const [column, spec] of Object.entries(STATES) as [Written, (typeof STATES)[Written]][]) {
    const { id } = states.find(({ name }) => name.toLowerCase() === spec.name.toLowerCase()) ?? (await api<State>("POST", `${at}states/`, spec));
    stateOf[column] = id;
    columns.set(id, column);
  }

  const cardOf = (one: WorkItem): PlaneCard => {
    const html = one.description_html ?? "";
    const ref = `${wanted}-${one.sequence_id}`;
    const own = one.external_source === SOURCE;
    const text = plain(html.replace(/<(?:br|\/p|\/li|\/h\d)[^>]*>/g, "\n").replace(/<[^>]*>/g, ""));
    return {
      id: one.id,
      ref,
      html,
      item: unpacked(own ? plain(KEPT.exec(html)?.[1] ?? "") : "", { slug: own ? one.external_id! : ref.toLowerCase(), title: one.name, text }),
      column: columns.get(one.state) ?? "idea",
      assigned: one.assignees.length > 0,
      updated: Date.parse(one.updated_at),
    };
  };

  const items = `${at}work-items/`;
  /** How a card looks in a column; one that is done keeps its names. */
  const look = (column: Written) => ({ state: stateOf[column], ...(column !== "done" && { assignees: named(column) ? [me.id] : [] }) });
  const tracker: Tracker<PlaneCard> = {
    name: `plane ${workspace}/${wanted} as ${me.display_name}`,
    finds: true,
    // The last changed come first.
    cards: async (since) => (await all<WorkItem>(`${items}?order_by=-updated_at`, (last) => Date.parse(last.updated_at) >= since)).sort((a, b) => a.sequence_id - b.sequence_id).map(cardOf),
    async create(content, column) {
      const { item } = content;
      const html = body(facts(item).map(([name, value]) => fact(name, value)).join(""), content);
      const made = await api<WorkItem | { error: string; id: string }>("POST", items, { name: titled(item), description_html: html, ...look(column), external_id: item.slug, external_source: SOURCE }, 409);
      // Another run has written it a moment ago.
      return "error" in made ? cardOf(await api<WorkItem>("PATCH", `${items}${made.id}/`, look(column))) : cardOf(made);
    },
    async change(card, { column, content }) {
      const changed = await api<WorkItem | { error: string }>("PATCH", `${items}${card.id}/`, { ...(content && { description_html: body(card.html, content) }), ...(column && look(column)) }, 404);
      return "error" in changed ? card : cardOf(changed);
    },
    comment: ({ id }, text) => api("POST", `${items}${id}/comments/`, { comment_html: `<p>${text}</p>` }),
  };
  return leased(tracker, new Leases(place.dir, world.git, repo, place.objects), place, world.now);
}

function real({ repo, key_file: keyFile, key_env: keyEnv = "PLANE_API_KEY" }: PlaneOptions, { dir, project, signal }: Place): World {
  return { fetch, git: gitIn(dir, String(repo), signal, project), key: keyFile === undefined ? process.env[keyEnv] : readFileSync(keyFile, "utf8").trim(), pauseMs: 1000, crowdedMs: 15_000, now: Date.now };
}
