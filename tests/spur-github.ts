/** GitHub for tests: issues in memory behind `gh api`. */
import { github, type GitHubOptions, type World } from "../packages/spur/src/backlog/github.ts";
import { sharedGit } from "./spur-shared-git.ts";

export interface FakeIssue {
  number: number;
  html_url: string;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: { name: string }[];
  assignees: { login: string }[];
  updated_at: string;
  author_association: string;
  user: { login: string };
}

export function fakeGitHub() {
  const git = sharedGit();
  const issues: FakeIssue[] = [];
  const comments: { issue: number; body: string }[] = [];
  const board: string[][] = [];
  const calls: string[] = [];
  const clock = { now: Date.UTC(2026, 11, 28) };
  /** Set to make every call fail. */
  const down = { on: false };

  const at = () => new Date(clock.now).toISOString();

  const write = (title: string, body: string, more: Partial<FakeIssue> = {}): FakeIssue => {
    const number = issues.length + 1;
    const issue: FakeIssue = { number, html_url: `https://github.com/o/r/issues/${number}`, title, body, state: "open", labels: [{ name: "autodev" }], assignees: [], updated_at: at(), author_association: "MEMBER", user: { login: "person" }, ...more };
    issues.push(issue);
    return issue;
  };

  function answer(login: string, args: string[], input?: string): unknown {
    if (args[0] === "project") {
      board.push(args.slice(1));
      if (args[1] === "view") return { id: "P" };
      if (args[1] === "field-list") return { fields: [{ id: "F", name: "Status", options: ["Todo", "In Progress", "Done"].map((name) => ({ id: `o:${name}`, name })) }] };
      return { id: `I${args[args.indexOf("--url") + 1]?.split("/").at(-1)}` };
    }
    const path = args.find((arg) => arg === "user" || arg.startsWith("repos/"))!;
    const method = args.includes("--method") ? args[args.indexOf("--method") + 1] : "GET";
    calls.push(`${method} ${path}`);
    const sent = input === undefined ? {} : (JSON.parse(input) as Record<string, unknown>);
    if (path === "user") return { login };
    if (path === "repos/o/r") return { default_branch: "main", has_issues: true, permissions: { push: login !== "guest" } };
    if (path.includes("/issues?")) {
      const since = new URLSearchParams(path.split("?")[1]).get("since") ?? "";
      return [issues.filter((issue) => issue.updated_at >= since).map((issue) => ({ ...issue }))];
    }
    const [, number, rest] = /\/issues(?:\/(\d+)(\/comments)?)?$/.exec(path)!;
    if (number === undefined) return write(String(sent.title), String(sent.body), { user: { login }, labels: (sent.labels as string[]).map((name) => ({ name })), assignees: ((sent.assignees ?? []) as string[]).map((one) => ({ login: one })) });
    const issue = issues[Number(number) - 1]!;
    if (rest !== undefined) return comments.push({ issue: issue.number, body: String(sent.body) }), {};
    if (method === "PATCH")
      Object.assign(issue, {
        updated_at: at(),
        ...(sent.body !== undefined && { body: String(sent.body) }),
        ...(sent.state !== undefined && { state: sent.state }),
        ...(sent.labels !== undefined && { labels: (sent.labels as string[]).map((name) => ({ name })) }),
        ...(sent.assignees !== undefined && { assignees: (sent.assignees as string[]).map((one) => ({ login: one })) }),
      });
    return { ...issue };
  }

  /** Another run, on a machine of its own. */
  const join = (login: string, owner: string, options: Partial<GitHubOptions> = {}) => {
    const { dir, run } = git.place(down);
    const world: World = {
      gh: async (args, input) => {
        await new Promise((next) => setTimeout(next, 1));
        if (down.on) throw new Error("gh failed: no route to host");
        return JSON.stringify(answer(login, args, input));
      },
      git: run,
      url: git.remote,
      pauseMs: 0,
      now: () => clock.now,
    };
    return github({ repo: "o/r", ...options }, { owner, dir, target: "dev", ...git.project, signal: new AbortController().signal }, world);
  };

  const STATES = { claimed: "autodev:working", merged: "autodev:merged", blocked: "autodev:blocked", handed_over: "autodev:person" };
  /** What people see. */
  const seen = () =>
    issues.map(({ title, state, labels, assignees }) => ({
      title,
      column: state === "closed" ? "done" : (Object.entries(STATES).find(([, label]) => labels.some(({ name }) => name === label))?.[0] ?? "open"),
      names: assignees.map((one) => one.login),
    }));
  /** What a person does to a card. */
  const put = (index: number, column: "open" | "done") => void Object.assign(issues[index]!, { updated_at: at() }, column === "done" ? { state: "closed" } : { labels: [{ name: "autodev" }] });
  return { ...git, join, write, put, seen, texts: () => issues.map((one) => one.body), issues, comments: () => comments.map(({ body }) => body), board, calls, clock, down };
}
