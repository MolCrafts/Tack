/** Plane for tests: one workspace in memory behind its REST API. */
import { plane, type PlaneOptions, type World } from "../packages/spur/src/backlog/plane.ts";
import { sharedGit } from "./spur-shared-git.ts";

interface Work {
  id: string;
  sequence_id: number;
  name: string;
  description_html: string;
  state: string;
  assignees: string[];
  updated_at: string;
  external_id: string | null;
  external_source: string | null;
}

export function fakePlane({ project = true, size = 2 } = {}) {
  const git = sharedGit();
  const projects = project ? [{ id: "p1", identifier: "ATV", name: "Atomiverse" }] : [];
  // What Plane starts a project with.
  const states = [["Backlog", "backlog"], ["Todo", "unstarted"], ["In Progress", "started"], ["Done", "completed"], ["Cancelled", "cancelled"]].map(([name, group]) => ({ id: `s:${name}`, name: name!, group: group! }));
  const work: Work[] = [];
  const comments: string[] = [];
  const calls: string[] = [];
  const clock = { now: Date.UTC(2026, 11, 28) };
  const down = { on: false };
  /** How many of the next requests are too many. */
  const crowded = { left: 0 };

  const at = () => new Date(clock.now).toISOString();

  const write = (name: string, text: string, more: Partial<Work> = {}): Work => {
    const one: Work = { id: `w${work.length + 1}`, sequence_id: work.length + 1, name, description_html: `<p>${text}</p>`, state: "s:Todo", assignees: [], updated_at: at(), external_id: null, external_source: null, ...more };
    work.push(one);
    return one;
  };

  function answer(login: string, method: string, path: string, query: URLSearchParams, sent: Record<string, unknown>): [number, unknown] {
    // Pages of a few, so that everything has several.
    const page = <T>(all: T[]): [number, unknown] => {
      const from = Number(query.get("cursor") ?? 0);
      return [200, { results: structuredClone(all.slice(from, from + size)), next_cursor: String(from + size), next_page_results: from + size < all.length }];
    };
    if (path === "users/me/") return [200, { id: `u:${login}`, display_name: login }];
    if (path === "workspaces/will/projects/") {
      if (method === "GET") return page(projects);
      projects.push({ id: `p${projects.length + 1}`, identifier: String(sent.identifier), name: String(sent.name) });
      return [201, projects.at(-1)];
    }
    const [, rest] = /^workspaces\/will\/projects\/p\d\/(.*)$/.exec(path) ?? [];
    if (rest === "states/") {
      if (method === "GET") return page(states);
      states.push({ id: `s:${String(sent.name)}`, name: String(sent.name), group: String(sent.group) });
      return [201, states.at(-1)];
    }
    if (rest === "work-items/") {
      if (method === "GET") return page(query.get("order_by") === "-updated_at" ? [...work].sort((a, b) => b.updated_at.localeCompare(a.updated_at)) : work);
      const same = work.find((other) => other.external_id !== null && other.external_id === sent.external_id);
      return same === undefined ? [201, structuredClone(write(String(sent.name), "", sent as Partial<Work>))] : [409, { error: "exists", id: same.id }];
    }
    const [, id, comment] = /^work-items\/(\w+)\/(comments\/)?$/.exec(rest ?? "") ?? [];
    const one = work.find((other) => other.id === id);
    if (one === undefined) return [404, { error: "not found" }];
    if (comment !== undefined) return comments.push(String(sent.comment_html)), [201, {}];
    if (method === "PATCH") Object.assign(one, sent, { updated_at: at() });
    return [200, structuredClone(one)];
  }

  const join = (login: string, owner: string, options: Partial<PlaneOptions> = {}, key: string | undefined = "k") => {
    const { dir, run } = git.place(down);
    const world: World = {
      fetch: async (url, { method, headers, body }) => {
        await new Promise((next) => setTimeout(next, 1));
        if (down.on) throw new Error("fetch failed");
        const { origin, pathname, searchParams } = new URL(url);
        calls.push(`${method} ${origin}${pathname}`);
        const [status, value] = headers["x-api-key"] !== "k" ? [401, {}] : crowded.left-- > 0 ? [429, {}] : answer(login, method, pathname.replace("/api/v1/", ""), searchParams, body === undefined ? {} : (JSON.parse(body) as Record<string, unknown>));
        return { status, text: async () => JSON.stringify(value) };
      },
      git: run,
      key,
      pauseMs: 0,
      crowdedMs: 1,
      now: () => clock.now,
    };
    return plane({ url: "http://pm.test/", workspace: "will", project: "atv", repo: git.remote, ...options }, { owner, dir, target: "dev", ...git.project, signal: new AbortController().signal }, world);
  };

  const COLUMNS: Record<string, string> = { Todo: "open", "In Progress": "claimed", Merged: "merged", Blocked: "blocked", "Needs a person": "handed_over", Done: "done" };
  const seen = () => work.map(({ name, state, assignees }) => ({ title: name, column: COLUMNS[state.slice(2)] ?? state.slice(2), names: assignees.map((one) => one.slice(2)) }));
  const put = (index: number, column: "open" | "done") => void Object.assign(work[index]!, { updated_at: at(), state: column === "done" ? "s:Done" : "s:Todo" });
  return { ...git, join, write, put, seen, texts: () => work.map((one) => one.description_html), work, projects, states, comments: () => comments.map((one) => one.replace(/^<p>|<\/p>$/g, "")), calls, clock, down, crowded };
}
