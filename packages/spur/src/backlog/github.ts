/**
 * Items as issues of a GitHub repository, with the label `autodev` and one for
 * where they are; a project board shows the same when one is named.
 */
import { command, readRemote } from "../core/process.js";
import type { Item } from "../loop/types.js";
import type { Backlog, Place } from "./backlog.js";
import { type Card, type Column, facts, formatDeps, leased, packed, titled, type Tracker, unpacked } from "./leased.js";
import { ghEnv, type Git, gitIn, Leases, paced } from "./leases.js";

export interface GitHubOptions {
  /** owner/name */
  repo: string;
  /** The number of a project board to show the items on, and whose it is (the repository's owner). */
  project?: number;
  project_owner?: string;
}

/** The outside world, for tests to replace. */
export interface World {
  /** Runs `gh`. */
  gh(args: string[], input?: string): Promise<string>;
  git: Git;
  /** Where the leases are pushed to. */
  url: string;
  /** Between two writes: GitHub asks for a second. */
  pauseMs: number;
  now(): number;
}

interface Issue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: "open" | "closed";
  labels: { name: string }[];
  assignees: { login: string }[];
  updated_at: string;
  author_association: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

type IssueCard = Card & { issue: Issue };

/** Shared with WiSE's AutoDev: marks on the board, not a name. */
const LABEL = "autodev";
const LABELS = { claimed: "autodev:working", merged: "autodev:merged", blocked: "autodev:blocked", handed_over: "autodev:person" } as const;
const SHOWN: Record<Column, string> = { idea: "Todo", open: "Todo", claimed: "In Progress", merged: "Done", done: "Done", blocked: "Todo", handed_over: "Todo" };
/** On a public repository anybody can write an issue, and what an item says is work for an agent. */
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];
const OPEN = "<!-- autodev-item ";
const CLOSE = " -->";

export async function github(options: GitHubOptions, place: Place, world: World = real(options, place)): Promise<Backlog> {
  const { repo, project, project_owner: projectOwner = String(repo).split("/")[0]! } = options;
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('spur: the github backlog needs the repository, as {"kind":"github","repo":"owner/name"}');
  if (project !== undefined && (!Number.isSafeInteger(project) || project < 1)) throw new Error("spur: backlog.project is the number of a GitHub project");
  const { gh } = world;
  const write = paced(world.pauseMs);
  const api = async <T>(method: string, path: string, payload?: object): Promise<T> => {
    const ask = () => gh(["api", "--hostname", "github.com", "--method", method, path, ...(payload ? ["--input", "-"] : [])], payload && JSON.stringify(payload));
    return JSON.parse(await (method === "GET" ? readRemote(ask, place.signal) : write(ask))) as T;
  };

  const { login } = await api<{ login: string }>("GET", "user");
  const its = await api<{ has_issues: boolean; permissions?: { push?: boolean } }>("GET", `repos/${repo}`);
  if (!its.has_issues || its.permissions?.push !== true) throw new Error(`spur: the backlog needs issues and the right to push in ${repo}; ${its.has_issues ? `${login} may not push there` : "its issues are switched off"}`);
  const board = project === undefined ? undefined : await openBoard(gh, project, projectOwner);

  const tracker: Tracker = {
    name: `github ${repo}`,
    user: login,
    finds: false,
    async cards(since) {
      const pages = JSON.parse(await readRemote(() => gh(["api", "--hostname", "github.com", "--paginate", "--slurp", `repos/${repo}/issues?labels=${LABEL}&state=all&per_page=100${since === undefined ? "" : `&since=${new Date(since).toISOString()}`}`]), place.signal)) as Issue[][];
      return pages
        .flat()
        .filter((issue) => issue.pull_request === undefined && (TRUSTED.includes(issue.author_association) || issue.user?.login === login))
        .sort((a, b) => a.number - b.number)
        .map(cardOf);
    },
    async create(item, column, refs) {
      const body = [...facts(item, refs).flatMap(([name, value]) => [`**${name}**: ${value}`, ""]), `${OPEN}${packed(item)}${CLOSE}`].join("\n");
      const issue = await api<Issue>("POST", `repos/${repo}/issues`, { title: titled(item), body, labels: [LABEL, ...(column in LABELS ? [LABELS[column as keyof typeof LABELS]] : [])], ...((column === "claimed" || column === "merged") && { assignees: [login] }) });
      await board?.put(issue.html_url, SHOWN[column], write);
      return cardOf(issue);
    },
    async update(card, item, refs) {
      const { issue } = card as IssueCard;
      const current = issue.body ?? "";
      const body =
        current.includes(OPEN)
          ? [...facts(item, refs).flatMap(([name, value]) => [`**${name}**: ${value}`, ""]), `${OPEN}${packed(item)}${CLOSE}`].join("\n")
          : mergeHumanMarkdown(current, item, refs);
      const updated = await api<Issue>("PATCH", `repos/${repo}/issues/${issue.number}`, { body });
      (card as IssueCard).issue = { ...issue, body: updated.body ?? body };
      return true;
    },
    async move(card, column) {
      const { issue } = card as IssueCard;
      const others = issue.labels.map(({ name }) => name).filter((name) => !(Object.values(LABELS) as string[]).includes(name));
      const label = column === "done" ? LABELS.merged : column in LABELS ? LABELS[column as keyof typeof LABELS] : undefined;
      const assignees = column === "claimed" || column === "merged" ? [login] : column === "done" ? issue.assignees.map((one) => one.login) : [];
      await api("PATCH", `repos/${repo}/issues/${issue.number}`, { labels: [...others, ...(label === undefined ? [] : [label])], assignees, state: column === "done" ? "closed" : "open" });
      await board?.put(issue.html_url, SHOWN[column], write);
      return true;
    },
    comment: async ({ id }, text) => void (await api("POST", `repos/${repo}/issues/${id}/comments`, { body: text })),
  };
  return leased(tracker, new Leases(place.dir, world.git, world.url, place.objects), place, world.now);
}

function mergeHumanMarkdown(current: string, item: Item, refs?: ReadonlyMap<string, string>): string {
  const deps = formatDeps(item.after, refs);
  const cleaned = current.replace(/\n*\*\*Depends on\*\*:[^\n]*/g, "").trimEnd();
  const parts = [cleaned, ...(deps ? [`**Depends on**: ${deps}`] : []), `${OPEN}${packed(item)}${CLOSE}`].filter(Boolean);
  return parts.join("\n\n");
}

function cardOf(issue: Issue): IssueCard {
  const has = (label: string) => issue.labels.some(({ name }) => name === label);
  const column = (Object.keys(LABELS) as (keyof typeof LABELS)[]).find((one) => has(LABELS[one])) ?? "open";
  const text = issue.body ?? "";
  const from = text.lastIndexOf(OPEN);
  const json = from < 0 ? undefined : text.slice(from + OPEN.length, text.indexOf(CLOSE, from));
  return { id: String(issue.number), ref: `#${issue.number}`, issue, item: unpacked(json, { slug: `issue-${issue.number}`, title: issue.title, text }), column: issue.state === "closed" ? "done" : column, assigned: issue.assignees.length > 0, updated: Date.parse(issue.updated_at) };
}

type Board = { put(url: string, column: string, write: <T>(work: () => Promise<T>) => Promise<T>): Promise<void> };

/** The project board shows the items; nothing is read from it. */
async function openBoard(gh: World["gh"], number: number, owner: string): Promise<Board> {
  const ask = async <T>(...args: string[]): Promise<T> => JSON.parse(await gh(["project", ...args, "--format", "json"])) as T;
  const [{ id }, { fields }] = await Promise.all([
    ask<{ id: string }>("view", String(number), "--owner", owner),
    ask<{ fields: { id: string; name: string; options?: { id: string; name: string }[] }[] }>("field-list", String(number), "--owner", owner, "--limit", "100"),
  ]).catch((error: unknown) => {
    throw new Error(`spur: project ${number} of ${owner} cannot be read; without the right to, a person runs: gh auth refresh -s project (${String(error)})`);
  });
  const status = fields.find(({ name }) => name === "Status");
  return {
    async put(url, column, write) {
      const item = await write(() => ask<{ id: string }>("item-add", String(number), "--owner", owner, "--url", url));
      const option = status?.options?.find(({ name }) => name.toLowerCase() === column.toLowerCase());
      if (option !== undefined) await write(() => ask("item-edit", "--id", item.id, "--project-id", id, "--field-id", status!.id, "--single-select-option-id", option.id));
    },
  };
}

function real({ repo }: GitHubOptions, { dir, project, signal }: Place): World {
  const url = `https://github.com/${repo}.git`;
  return {
    gh: (args, input) => command("gh", args, { cwd: process.cwd(), signal, env: ghEnv(), ...(input !== undefined && { input }) }),
    git: gitIn(dir, url, signal, project),
    url,
    pauseMs: 1000,
    now: Date.now,
  };
}
