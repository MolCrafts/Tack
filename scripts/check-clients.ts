/**
 * Type-check the browser clients (packages/<name>/client, scripts/plugin-viewers)
 * with tsconfig.clients.json. They are plain JavaScript, so they are checked
 * more loosely than the sources: a client that imports a type pulls its source
 * in, and errors there belong to the root tsconfig.json, not to this check.
 *
 *   node scripts/check-clients.ts      (npm run typecheck runs it)
 */
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const CLIENT = /^(packages\/[^/]+\/client|scripts\/plugin-viewers)\//u;

const run = spawnSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", "tsconfig.clients.json", "--pretty", "false"], { cwd: root, encoding: "utf8" });
const lines = run.stdout.split("\n").filter(Boolean);
/** An error and the indented lines that explain it. */
const errors = lines.reduce<string[][]>((found, line) => (line.startsWith(" ") && found.length > 0 ? [...found.slice(0, -1), [...found.at(-1)!, line]] : [...found, [line]]), []);
// An error without a file (a broken config, no compiler) must not look like success.
const ours = errors.filter(([head]) => CLIENT.test(head!) || !/^\S+\(\d+,\d+\): /u.test(head!));
if (ours.length > 0 || (run.status !== 0 && errors.length === 0)) {
  process.stderr.write(`${ours.flat().join("\n")}${run.stderr}\n`);
  process.exitCode = 1;
}
