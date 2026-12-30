/**
 * Items as work items of a project in Plane (https://plane.so): the
 * project's states are the columns of its board. The leases need a git
 * repository that everybody can push to, as a rule the project's own.
 *
 * What is in a state of the group `backlog` is an idea: it is taken once a
 * person moves it to Todo.
 */
import type { Item } from "../loop/types.js";
import type { Backlog, Place } from "./backlog.js";
import { type Card, type Column, facts, formatDeps, leased, packed, titled, type Tracker, unpacked } from "./leased.js";
import { type Git, gitIn, Leases, paced } from "./leases.js";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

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
  next_cursor?: string;
  next_page_results?: boolean;
}

/** The mark on the board, not a name: WiSE's AutoDev reads and writes the same one, so that no item is done twice. */
const SOURCE = "autodev";
/** The state for each column; those Plane does not start a project with are created. */
const STATES: Record<Exclude<Column, "idea">, { name: string; group: string; color: string }> = {
  open: { name: "Todo", group: "unstarted", color: "#60646C" },
  claimed: { name: "In Progress", group: "started", color: "#F59E0B" },
  handed_over: { name: "Needs a person", group: "started", color: "#5E6AD2" },
  blocked: { name: "Blocked", group: "started", color: "#E5484D" },
  merged: { name: "Merged", group: "started", color: "#8FC99A" },
  done: { name: "Done", group: "completed", color: "#46A758" },
};
const COLUMNS = Object.keys(STATES) as (keyof typeof STATES)[];

export async function plane(options: PlaneOptions, place: Place, world: World = real(options, place)): Promise<Backlog> {
  const { url, workspace, project: identifier, create, repo, key_env: keyEnv = "PLANE_API_KEY" } = options;
  for (const [name, value] of Object.entries({ url, workspace, project: identifier, repo })) if (typeof value !== "string" || value === "") throw new Error(`spur: the plane backlog needs ${name}, as {"kind":"plane","url":"https://plane.example.org","workspace":"team","project":"ENG","repo":"<git URL everybody can push to>"}`);
  const { key } = world;
  if (key === undefined || key === "") throw new Error(`spur: the plane backlog needs an API key (Plane: profile settings, API tokens), in the file that backlog.key_file names or in the environment variable ${keyEnv}`);
  const turn = paced(world.pauseMs);
  const root = `${url.replace(/\/+$/, "")}/api/v1`;

  /** `other`: a status besides success that is an answer as well. */
  const api = <T>(method: string, path: string, payload?: object, other?: number): Promise<T> =>
    turn(async () => {
      for (let i = 0; ; i++) {
        // A redirect would take the key elsewhere.
        const answer = await world.fetch(`${root}/${path}`, { method, headers: { "x-api-key": key, "content-type": "application/json" }, signal: AbortSignal.any([place.signal, AbortSignal.timeout(60_000)]), redirect: "error", ...(payload !== undefined && { body: JSON.stringify(payload) }) });
        const text = await answer.text();
        if (answer.status < 300 || answer.status === other) return JSON.parse(text) as T;
        if (answer.status !== 429 || i === 5) throw new Error(`plane: ${method} ${path}: HTTP ${answer.status} ${text.slice(0, 300)}`);
        await sleep(world.crowdedMs, undefined, { signal: place.signal });
      }
    });
  /** Page by page, as long as `more` says so. */
  const all = async <T>(path: string, more: (last: T) => boolean = () => true): Promise<T[]> => {
    const out: T[] = [];
    for (let cursor: string | undefined; ; ) {
      const page = await api<Page<T> | T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=500${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
      if (Array.isArray(page)) return page;
      out.push(...page.results);
      if (page.next_page_results !== true || page.next_cursor === undefined || !more(page.results.at(-1)!)) return out;
      cursor = page.next_cursor;
    }
  };

  const me = await api<{ id: string; display_name?: string }>("GET", "users/me/");
  const home = `workspaces/${encodeURIComponent(workspace)}/projects/`;
  const wanted = identifier.toUpperCase();
  let project = (await all<{ id: string; identifier: string }>(home)).find((one) => one.identifier.toUpperCase() === wanted);
  if (project === undefined) {
    if (typeof create !== "string" || create === "") throw new Error(`spur: ${workspace} has no project ${wanted} that this key can see; to create it, give backlog.create its name`);
    project = await api<{ id: string; identifier: string }>("POST", home, { name: create, identifier: wanted });
  }
  const at = `${home}${project.id}/`;

  const states = await all<State>(`${at}states/`);
  const stateOf = {} as Record<keyof typeof STATES, string>;
  for (const column of COLUMNS) {
    const { name, group, color } = STATES[column];
    const found = states.find((one) => one.name.toLowerCase() === name.toLowerCase());
    stateOf[column] = (found ?? (await api<State>("POST", `${at}states/`, { name, group, color }))).id;
  }

  const columnOf = (state: string | null): Column => {
    const own = COLUMNS.find((column) => stateOf[column] === state);
    if (own !== undefined) return own;
    // A column people added: by what Plane counts it as.
    const group = states.find(({ id }) => id === state)?.group;
    return group === "completed" || group === "cancelled" ? "done" : group === "started" ? "claimed" : group === "unstarted" ? "open" : "idea";
  };
  type PlaneCard = Card & { own: boolean; html: string };
  const cardOf = (one: WorkItem): PlaneCard => {
    const html = one.description_html ?? "";
    const own = one.external_source === SOURCE && one.external_id !== null;
    const json = own ? /<code[^>]*>\s*(\{[\s\S]*?\})\s*<\/code>/.exec(html)?.[1] : undefined;
    return {
      id: one.id,
      ref: `${wanted}-${one.sequence_id}`,
      own,
      html,
      item: unpacked(json === undefined ? undefined : plain(json), { slug: own ? one.external_id! : `${wanted.toLowerCase()}-${one.sequence_id}`, title: one.name, text: plain(html.replace(/<(?:br|\/p|\/li|\/h\d)[^>]*>/g, "\n").replace(/<[^>]*>/g, "")) }),
      column: columnOf(one.state),
      assigned: one.assignees.length > 0,
      updated: Date.parse(one.updated_at),
    };
  };

  const renderHtml = (item: Item, refs?: ReadonlyMap<string, string>) =>
    `${facts(item, refs).map(([name, value]) => `<p><strong>${name}</strong>: ${value}</p>`).join("")}<pre><code>${packed(item)}</code></pre>`;

  const mergeHumanHtml = (html: string, item: Item, refs?: ReadonlyMap<string, string>) => {
    const deps = formatDeps(item.after, refs);
    const cleaned = html
      .replace(/<p><strong>Depends on<\/strong>:[\s\S]*?<\/p>/g, "")
      // Strip only previously appended autodev metadata `<pre><code>{...}</code></pre>`, never user code blocks.
      .replace(/<pre><code>(\{[\s\S]*?\})<\/code><\/pre>/g, (match, json: string) => {
        try {
          const parsed = JSON.parse(plain(json)) as { slug?: unknown; kind?: unknown; acceptance?: unknown };
          return typeof parsed.slug === "string" && typeof parsed.kind === "string" && typeof parsed.acceptance === "string" ? "" : match;
        } catch {
          return match;
        }
      })
      .trim();
    return `${cleaned}${deps ? `<p><strong>Depends on</strong>: ${deps}</p>` : ""}<pre><code>${packed(item)}</code></pre>`;
  };

  const items = `${at}work-items/`;
  const tracker: Tracker = {
    name: `plane ${workspace}/${wanted}`,
    user: (me.display_name ?? "").replace(/[^\w-]/g, "") || me.id.slice(0, 8),
    finds: true,
    // The last changed come first.
    cards: async (since = 0) => (await all<WorkItem>(`${items}?order_by=-updated_at`, (last) => Date.parse(last.updated_at) >= since)).sort((a, b) => a.sequence_id - b.sequence_id).map(cardOf),
    async create(item, column, refs) {
      const made = await api<WorkItem | { error: string; id: string }>(
        "POST",
        items,
        {
          name: titled(item),
          // `facts` are escaped already.
          description_html: renderHtml(item, refs),
          state: stateOf[column as keyof typeof STATES],
          assignees: column === "claimed" || column === "merged" ? [me.id] : [],
          external_id: item.slug,
          external_source: SOURCE,
        },
        409,
      );
      if (!("error" in made)) return cardOf(made);
      // Another run has written it a moment ago.
      const card: PlaneCard = { id: made.id, own: true, html: renderHtml(item, refs), item, column, assigned: false, updated: 0 };
      await this.move(card, column);
      return card;
    },
    async update(card, item, refs) {
      const pcard = card as PlaneCard;
      const html = pcard.own ? renderHtml(item, refs) : mergeHumanHtml(pcard.html ?? "", item, refs);
      const answer = await api<{ error?: string }>("PATCH", `${items}${card.id}/`, { description_html: html }, 404);
      if (answer.error === undefined) pcard.html = html;
      return answer.error === undefined;
    },
    move: async ({ id }, column) => {
      const assignees = column === "claimed" || column === "merged" ? [me.id] : column === "done" ? undefined : [];
      const answer = await api<{ error?: string }>("PATCH", `${items}${id}/`, { state: stateOf[column as keyof typeof STATES], ...(assignees !== undefined && { assignees }) }, 404);
      return answer.error === undefined;
    },
    comment: async ({ id }, text) => void (await api("POST", `${items}${id}/comments/`, { comment_html: `<p>${text}</p>` })),
  };
  return leased(tracker, new Leases(place.dir, world.git, repo, place.objects), place, world.now);
}

const SIGNS: Record<string, string> = { lt: "<", gt: ">", quot: '"', "#39": "'", "#x27": "'", nbsp: " ", amp: "&" };
const plain = (html: string) => html.replace(/&(lt|gt|quot|#39|#x27|nbsp|amp);/g, (_, name: string) => SIGNS[name]!);

function real({ repo, key_file: keyFile, key_env: keyEnv = "PLANE_API_KEY" }: PlaneOptions, { dir, project, signal }: Place): World {
  return { fetch, git: gitIn(dir, String(repo), signal, project), key: keyFile === undefined ? process.env[keyEnv] : readFileSync(keyFile, "utf8").trim(), pauseMs: 1000, crowdedMs: 15_000, now: Date.now };
}
