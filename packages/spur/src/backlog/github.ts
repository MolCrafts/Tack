/**
 * Items as issues of a GitHub repository, with the label `autodev` and one for
 * where they are; a project board shows the same when one is named.
 */
import { command } from "../core/process.js";
import type { Backlog, Place } from "./backlog.js";
import { type Card, type Content, facts, leased, named, packed, titled, type Tracker, unpacked, type Written } from "./leased.js";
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
  assignees: unknown[];
  updated_at: string;
  author_association: string;
  user: { login: string } | null;
  pull_request?: unknown;
}

type IssueCard = Card & { issue: Issue };

/** Shared with WiSE's AutoDev: marks on the board, not a name. */
const LABEL = "autodev";
/** `merged` is looked for before `done`, which is a closed issue. */
const LABELS: Partial<Record<Written, string>> = { claimed: "autodev:working", merged: "autodev:merged", blocked: "autodev:blocked", handed_over: "autodev:person", done: "autodev:merged" };
/** The status on a project board, where it is not Todo. */
const STATUS: Partial<Record<Written, string>> = { claimed: "In Progress", merged: "Done", done: "Done" };
/** On a public repository anybody can write an issue, and what an item says is work for an agent. */
const TRUSTED = ["OWNER", "MEMBER", "COLLABORATOR"];

const fact = (name: string, value: string) => `**${name}**: ${value}`;
const KEPT = /<!-- autodev-item ([^<>]*) -->/;
/** What is said already, with what the item builds on and the item itself anew. */
const body = (text: string, { item, depends }: Content): string =>
  [text.replace(KEPT, "").replace(/^\*\*Depends on\*\*:.*$/m, "").trim(), depends && fact("Depends on", depends), `<!-- autodev-item ${packed(item)} -->`].filter(Boolean).join("\n\n");

function cardOf(issue: Issue): IssueCard {
  const { number, title, state, labels } = issue;
  const text = issue.body ?? "";
  const column = (Object.keys(LABELS) as Written[]).find((one) => labels.some(({ name }) => name === LABELS[one])) ?? "open";
  return { id: String(number), ref: `#${number}`, issue, item: unpacked(KEPT.exec(text)?.[1], { slug: `issue-${number}`, title, text }), column: state === "closed" ? "done" : column, assigned: issue.assignees.length > 0, updated: Date.parse(issue.updated_at) };
}

export async function github(options: GitHubOptions, place: Place, world: World = real(options, place)): Promise<Backlog> {
  const { repo, project } = options;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('spur: the github backlog needs the repository, as {"kind":"github","repo":"owner/name"}');
  const write = paced(world.pauseMs);
  const api = async <T>(method: "GET" | "POST" | "PATCH", path: string, payload?: object, ...flags: string[]): Promise<T> => {
    const ask = () => world.gh(["api", "--hostname", "github.com", "--method", method, ...flags, path, ...(payload ? ["--input", "-"] : [])], payload && JSON.stringify(payload));
    return JSON.parse(await (method === "GET" ? ask() : write(ask))) as T;
  };

  const { login } = await api<{ login: string }>("GET", "user");
  const its = await api<{ has_issues: boolean; permissions: { push: boolean } }>("GET", `repos/${repo}`);
  if (!its.has_issues || !its.permissions.push) throw new Error(`spur: the backlog needs issues and the right to push in ${repo}; ${its.has_issues ? `${login} may not push there` : "its issues are switched off"}`);
  const onBoard = project === undefined ? undefined : await board(world.gh, String(project), options.project_owner ?? repo.split("/")[0]!, write);

  const issues = `repos/${repo}/issues`;
  /** How an issue looks in a column; one that is done keeps its names. */
  const look = (column: Written, labels: string[]) => ({ labels: [...labels, ...(LABELS[column] === undefined ? [] : [LABELS[column]])], ...(column !== "done" && { assignees: named(column) ? [login] : [] }) });
  const tracker: Tracker<IssueCard> = {
    name: `github ${repo} as ${login}`,
    finds: false,
    async cards(since) {
      const pages = await api<Issue[][]>("GET", `${issues}?labels=${LABEL}&state=all&per_page=100${since > 0 ? `&since=${new Date(since).toISOString()}` : ""}`, undefined, "--paginate", "--slurp");
      return pages
        .flat()
        .filter((issue) => issue.pull_request === undefined && (TRUSTED.includes(issue.author_association) || issue.user?.login === login))
        .sort((a, b) => a.number - b.number)
        .map(cardOf);
    },
    async create(content, column) {
      const text = facts(content.item).map(([name, value]) => fact(name, value)).join("\n\n");
      const issue = await api<Issue>("POST", issues, { title: titled(content.item), body: body(text, content), ...look(column, [LABEL]) });
      await onBoard?.(issue.html_url, column);
      return cardOf(issue);
    },
    async change({ id, issue }, { column, content }) {
      const others = issue.labels.map(({ name }) => name).filter((name) => !Object.values(LABELS).includes(name));
      const changed = await api<Issue>("PATCH", `${issues}/${id}`, { ...(content && { body: body(issue.body ?? "", content) }), ...(column && { ...look(column, others), state: column === "done" ? "closed" : "open" }) });
      if (column) await onBoard?.(issue.html_url, column);
      return cardOf(changed);
    },
    comment: ({ id }, text) => api("POST", `${issues}/${id}/comments`, { body: text }),
  };
  return leased(tracker, new Leases(place.dir, world.git, world.url, place.objects), place, world.now);
}

/** A project board that shows the items; nothing is read from it. */
async function board(gh: World["gh"], number: string, owner: string, write: ReturnType<typeof paced>): Promise<(url: string, column: Written) => Promise<void>> {
  const ask = async <T>(what: string, ...args: string[]): Promise<T> => JSON.parse(await gh(["project", what, ...args, "--format", "json"])) as T;
  const { id } = await ask<{ id: string }>("view", number, "--owner", owner);
  const { fields } = await ask<{ fields: { id: string; name: string; options?: { id: string; name: string }[] }[] }>("field-list", number, "--owner", owner, "--limit", "100");
  const status = fields.find(({ name }) => name === "Status");
  return async (url, column) => {
    const item = await write(() => ask<{ id: string }>("item-add", number, "--owner", owner, "--url", url));
    const option = status?.options?.find(({ name }) => name.toLowerCase() === (STATUS[column] ?? "Todo").toLowerCase());
    if (option !== undefined) await write(() => ask("item-edit", "--id", item.id, "--project-id", id, "--field-id", status!.id, "--single-select-option-id", option.id));
  };
}

function real({ repo }: GitHubOptions, { dir, project, signal }: Place): World {
  const url = `https://github.com/${repo}.git`;
  return { gh: (args, input) => command("gh", args, { cwd: process.cwd(), signal, env: ghEnv(), input }), git: gitIn(dir, url, signal, project), url, pauseMs: 1000, now: Date.now };
}
