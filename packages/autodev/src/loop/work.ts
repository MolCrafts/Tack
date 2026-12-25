/**
 * The work directories of the items: every build directory, environment and
 * scratch file of item <slug> is in /tmp/tack-work/<run>/<slug>/, on this host
 * and on the machine that builds. The loop removes it when the item has ended;
 * no agent has to remember to.
 */
import { exec } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { MolqClient } from "@tack/compute";

export const WORK = "/tmp/tack-work";

export interface Ended {
  /** The run's directory: /tmp/tack-work/<run>. */
  root: string;
  slugs: readonly string[];
  /** The cluster whose machine holds the same directories, where builds go to one. */
  cluster?: string;
}

export type ClearWork = (ended: Ended) => Promise<void>;

const plain = (name: string) => /^[\w][\w.-]*$/.test(name);

/** What the building machine runs: these items' directories, and any that nothing changed in for two days. */
export const remoteScript = (root: string, slugs: readonly string[]): string =>
  `rm -rf -- ${slugs.map((slug) => `${root}/${slug}`).join(" ")}; for d in ${WORK}/*/*/; do [ -d "$d" ] && [ -z "$(find "$d" -cmin -2880 -print -quit)" ] && rm -rf -- "$d"; done; rmdir ${WORK}/*/ 2>/dev/null; true`;

export function clearWork(cwd: string, molq: MolqClient, shell: (command: string) => Promise<unknown> = (command) => promisify(exec)(command, { timeout: 60_000 })): ClearWork {
  return async ({ root, slugs, cluster }) => {
    const mine = slugs.filter(plain);
    if (mine.length === 0 || !root.startsWith(`${WORK}/`) || !plain(root.slice(WORK.length + 1))) return;
    await Promise.all(mine.flatMap((slug) => [join(root, slug), join(cwd, ".tack", "tmp", slug)]).map((path) => rm(path, { recursive: true, force: true })));
    if (cluster === undefined || !plain(cluster)) return;
    const project = `'${join(cwd, ".tack").replaceAll("'", "'\\''")}'`;
    await shell(`${molq.command} job submit ${cluster} --project-root ${project} --name autodev-clear --cpus-per-task 1 --memory-bytes 1073741824 --time-limit-seconds 1800 -- bash -c '${remoteScript(root, mine)}'`);
  };
}
