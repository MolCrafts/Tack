/**
 * The host's own git. It works in checkouts a worker has written to, next to
 * the App's token, so a repository's configuration may not decide what runs:
 * no hooks, no fsmonitor, no signing program, no credential helper, no user or
 * system configuration, and an environment of a few names (./env.ts). Before
 * git enters a checkout, `sealCheckout` writes its configuration anew, which
 * removes what -c cannot switch off: filter and diff programs, includes, URL
 * rewrites, a proxy.
 *
 * A token goes to git in its environment, as a header for one URL: never on
 * the command line, in a file, or in a repository a worker can write to.
 */
import { lstatSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "@tack/lab";
import { gitEnv } from "./env.js";
import { exec, type ExecResult, run } from "./exec.js";

/** Where a repository is fetched from and pushed to; `token` is short-lived and never stored. */
export interface GitRemote {
  url: string;
  token?: string;
}

export interface GitOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Authenticate to this remote. */
  remote?: GitRemote;
}

const SAFE = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "commit.gpgSign=false", "credential.helper=", "submodule.recurse=false", "diff.ignoreSubmodules=dirty", "protocol.ext.allow=never"].flatMap((setting) => ["-c", setting]);

function basic(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString("base64");
}

function authEnv(remote: GitRemote | undefined): Record<string, string> {
  if (remote?.token === undefined) return {};
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${remote.url}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic(remote.token)}` };
}

function command(args: readonly string[], { remote, ...rest }: GitOptions): [string[], Omit<GitOptions, "remote"> & { env: Record<string, string> }] {
  return [["git", ...SAFE, ...args], { ...rest, env: { ...gitEnv(), ...authEnv(remote) } }];
}

/** Run git; the caller reads the exit code. */
export function tryGit(args: readonly string[], options: GitOptions): Promise<ExecResult> {
  return exec(...command(args, options));
}

/** Run git and require exit 0; the error names the command, never the token. */
export function git(args: readonly string[], options: GitOptions): Promise<string> {
  const [argv, rest] = command(args, options);
  const token = options.remote?.token;
  return run(argv, { ...rest, shown: `git ${args.join(" ")}`, ...(token !== undefined && { redact: [token, basic(token)] }) });
}

/** What a checkout's configuration keeps: how its files and objects are stored. */
const FORMAT = /^(core\.(repositoryformatversion|filemode|ignorecase|precomposeunicode|symlinks)|extensions\.(objectformat|refstorage))$/;

async function storedFormat(config: string, cwd: string): Promise<[string, string][]> {
  if (!lstatSync(config, { throwIfNoEntry: false })?.isFile()) return [];
  const listed = await tryGit(["config", "--file", config, "--no-includes", "--list", "-z"], { cwd });
  return listed.stdout.split("\0").flatMap((entry): [string, string][] => {
    const at = entry.indexOf("\n");
    const [key, value] = at < 0 ? [entry, "true"] : [entry.slice(0, at), entry.slice(at + 1)];
    return FORMAT.test(key) && /^\w+$/.test(value) ? [[key, value]] : [];
  });
}

/** Whether a checkout's `.git` is a directory of its own, as the host made it. */
export function ownsGitDir(path: string): boolean {
  return lstatSync(join(path, ".git"), { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Write a checkout's git configuration anew: its storage format, the mirror as `origin`, the bot's name, and nothing else. */
export async function sealCheckout(path: string, mirror: string, identity: { name: string; email: string }): Promise<void> {
  if (!ownsGitDir(path)) throw new Error(`the checkout's .git is no longer its own directory: ${path}`);
  const dir = join(path, ".git");
  rmSync(join(dir, "commondir"), { force: true }); // would make git read another directory's configuration
  const quoted = (value: string): string => `"${value.replace(/[\\"]/g, "\\$&")}"`;
  const kept = await storedFormat(join(dir, "config"), dirname(path));
  const lines = [
    ...kept.flatMap(([key, value]) => [`[${key.split(".")[0]}]`, `\t${key.split(".")[1]} = ${value}`]),
    "[core]", "\tbare = false", "\tlogallrefupdates = true",
    '[remote "origin"]', `\turl = ${quoted(mirror)}`, "\tfetch = +refs/heads/*:refs/remotes/origin/*",
    "[user]", `\tname = ${quoted(identity.name)}`, `\temail = ${quoted(identity.email)}`,
  ];
  writeAtomic(join(dir, "config"), `${lines.join("\n")}\n`);
}
