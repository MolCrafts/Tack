/**
 * The checkout a run works in. A session may be anywhere inside a project; what
 * a run writes, merges and locks belongs to the project's root, found here once.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { projectRoot } from "@tack/devkit";

export interface Checkout {
  root: string;
  /** The repository's own directory, the same for all of its worktrees; the root where there is none. */
  common: string;
  name: string;
  /** No other checkout of this machine has it, and this one keeps it: it names the directory the run builds in. */
  key: string;
}

function git(root: string, ...args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 }).trim() || undefined;
  } catch {
    // Not a repository, or no branch is checked out.
    return undefined;
  }
}

export function checkoutOf(cwd: string): Checkout {
  const root = realpathSync(projectRoot(cwd));
  const found = git(root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const common = found === undefined ? root : realpathSync(found);
  return { root, common, name: basename(root), key: createHash("sha256").update(`${common}\n${root}`).digest("hex").slice(0, 8) };
}

/** What a run holds while it is going. */
export interface Place {
  root: string;
  common: string;
  /** The branch it merges into. */
  target?: string;
  /** Its own branches start with this. */
  prefix: string;
}

export const placeOf = ({ root, common }: Checkout, args: { target_branch?: unknown; branch_prefix?: unknown } = {}): Place => {
  const target = String(args.target_branch ?? "") || git(root, "symbolic-ref", "--short", "HEAD");
  return { root, common, ...(target !== undefined && { target }), prefix: String(args.branch_prefix ?? "autodev/") };
};

/** Two such runs would merge past each other or share worktrees: in one checkout always, in two of one repository when they have a branch in common. */
export const clash = (a: Place, b: Place): boolean => a.root === b.root || (a.common === b.common && ((a.target !== undefined && a.target === b.target) || a.prefix === b.prefix));
