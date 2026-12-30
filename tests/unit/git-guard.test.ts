/** Whoever commits below `tack` does it under the name git is configured with, or not at all. */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "@rstest/core";
import { GIT_GUARD, guardGit } from "../../packages/devkit/src/git-guard.ts";
import { gitIn } from "../../packages/spur/src/backlog/leases.ts";

const home = mkdtempSync(join(tmpdir(), "git-guard-"));
/** As on a machine whose owner set nothing, whatever this one has. */
const bare: NodeJS.ProcessEnv = { PATH: process.env.PATH!.split(":").filter((dir) => dir !== GIT_GUARD).join(":"), HOME: home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LC_ALL: "C" };
const guarded = { ...bare };
guardGit(guarded);

/** A person's repository: it has a remote, so it is no test's own although it lies in the temporary directory. */
function project(named: boolean): string {
  const dir = mkdtempSync(join(home, "p-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { env: bare, stdio: "pipe" });
  git("init", "-q", "-b", "dev");
  git("remote", "add", "origin", "https://example.org/x.git");
  git("-c", "user.name=Owner", "-c", "user.email=owner@example.org", "commit", "-q", "--allow-empty", "-m", "start");
  if (named) for (const [key, value] of [["user.name", "Owner"], ["user.email", "owner@example.org"]] as const) git("config", key, value);
  writeFileSync(join(dir, "a"), "1");
  git("add", "a");
  return dir;
}
const sh = (dir: string, line: string, env = guarded) => {
  const { status, stdout, stderr } = spawnSync("sh", ["-c", line], { cwd: dir, env, encoding: "utf8" });
  return { status, said: stdout + stderr };
};
const last = (dir: string) => execFileSync("git", ["-C", dir, "log", "-1", "--format=%s|%an <%ae>|%cn <%ce>"], { env: bare, encoding: "utf8" }).trim();

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("the name a commit bears", () => {
  it("is the configured one, whatever name the call brings along", () => {
    for (const call of [
      "git commit -qm x",
      "git -c user.name=Codex -c user.email=codex@openai.com commit -qm x",
      "GIT_AUTHOR_NAME=Codex GIT_AUTHOR_EMAIL=c@c GIT_COMMITTER_NAME=Codex GIT_COMMITTER_EMAIL=c@c git commit -qm x",
      // What a worker did on 2026-12-30.
      "unset GIT_CONFIG_COUNT; git -C . -c user.email=codex@localhost commit -qm x",
    ]) {
      const dir = project(true);
      expect(sh(dir, call), call).toMatchObject({ status: 0 });
      expect(last(dir), call).toBe("x|Owner <owner@example.org>|Owner <owner@example.org>");
    }
  });

  it("is missing: nothing is committed, and the person is asked for it", () => {
    for (const call of ["git commit -qm x", "git -c user.name=Codex -c user.email=c@c commit -qm x", "GIT_AUTHOR_NAME=a GIT_AUTHOR_EMAIL=a@a GIT_COMMITTER_NAME=a GIT_COMMITTER_EMAIL=a@a git commit -qm x"]) {
      const dir = project(false);
      const { status, said } = sh(dir, call);
      expect(status, call).not.toBe(0);
      expect(said, call).toContain("tack: STOP.");
      expect(said, call).toContain("git config user.name");
      expect(last(dir), call).toContain("start|");
    }
  });

  it("is written into the configuration by nobody, and can be read", () => {
    const dir = project(true);
    for (const call of ["git config user.name Codex", "git config --local user.email c@c", "git config set user.name Codex", "git config --global user.name Codex", "git config --unset user.name", "git config --replace-all User.Name Codex", "git config --remove-section user", "git config author.name Codex", "git commit --author 'Codex <c@c>' -qm x", "git commit --author='Codex <c@c>' -qm x"])
      expect(sh(dir, call.replace("--global", "--global"), call.includes("--global") ? { ...guarded, HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/nonexistent/.gitconfig" } : guarded).said, call).toContain("tack: STOP.");
    expect(sh(dir, "git config user.name; git config --get user.email; git config get user.name || true; git config core.editor vi && git config core.editor").said).toContain("Owner\nowner@example.org\n");
    expect(sh(dir, "git config --list --local").said).toContain("user.name=Owner");
    expect(last(dir)).toContain("start|");
  });

  it("keeps the author of a commit that is carried over", () => {
    const dir = project(true);
    execFileSync("git", ["-C", dir, "-c", "user.name=Guest", "-c", "user.email=g@g", "commit", "-qm", "theirs"], { env: bare });
    expect(sh(dir, "git switch -qc other HEAD~1 && git cherry-pick dev >/dev/null").status).toBe(0);
    expect(last(dir)).toBe("theirs|Guest <g@g>|Owner <owner@example.org>");
  });

  it("is a test's own affair in a temporary repository without a remote elsewhere", () => {
    const dir = mkdtempSync(join(home, "t-"));
    expect(sh(dir, "git init -q && git config user.name t && git config user.email t@t && git -c user.name=u commit -q --allow-empty -m x")).toEqual({ status: 0, said: "" });
    expect(last(dir)).toBe("x|u <t@t>|u <t@t>");
  });

  it("leaves everything else to git: its output, its exit code, its input", () => {
    const dir = project(true);
    expect(sh(dir, "git status --short").said).toBe("A  a\n");
    expect(sh(dir, "git rev-parse --verify --quiet nothing").status).toBe(1);
    expect(sh(dir, "echo hello | git hash-object --stdin").said).toBe("ce013625030ba8dba906f756967f9e9ca394464a\n");
    expect(sh(dir, "git merge nothing")).toMatchObject({ status: 1, said: expect.not.stringContaining("STOP") });
  });
});

it("is found first by everything below tack, once, and keeps the names Tack was started with", () => {
  expect(guarded.PATH!.split(":")[0]).toBe(GIT_GUARD);
  const again = { ...guarded };
  guardGit(again);
  expect(again).toEqual(guarded);
  const env: NodeJS.ProcessEnv = { ...bare, GIT_AUTHOR_NAME: "Owner", GIT_AUTHOR_EMAIL: "o@o", GIT_COMMITTER_NAME: "Owner", GIT_COMMITTER_EMAIL: "o@o" };
  guardGit(env);
  const dir = project(false);
  expect(sh(dir, "git commit -qm x", env).status).toBe(0);
  expect(last(dir)).toBe("x|Owner <o@o>|Owner <o@o>");
});

it("bears the project's name on what spur writes down for other runs, and is not made up there either", async () => {
  const dir = mkdtempSync(join(home, "leases-"));
  execFileSync("git", ["init", "-q", "--bare", dir], { env: bare });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://example.org/x.git"], { env: bare });
  const kept = { ...process.env };
  Object.assign(process.env, guarded);
  try {
    const write = async (from: string) => {
      const git = gitIn(dir, "https://example.org/x.git", new AbortController().signal, from);
      const tree = (await git(["hash-object", "-t", "tree", "-w", "--stdin"], "")).trim();
      return (await git(["show", "-s", "--format=%an <%ae>|%cn <%ce>", (await git(["commit-tree", tree], "lease")).trim()])).trim();
    };
    expect(await write(project(true))).toBe("Owner <owner@example.org>|Owner <owner@example.org>");
    await expect(write(project(false))).rejects.toThrow("git knows no name to commit under");
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in kept)) delete process.env[name];
    Object.assign(process.env, kept);
  }
});
