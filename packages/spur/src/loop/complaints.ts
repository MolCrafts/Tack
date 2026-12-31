/** What the output of a failed check speaks of: read by program, to tell whose failure it is and whether others met the same one. */

const complaints = (output: string): string[] => output.split("\n").filter((line) => /fail|error/i.test(line));

/** Files named in its errors. */
export const pathsIn = (output: string): Set<string> => new Set(complaints(output).join("\n").match(/[\w.-]+(?:\/[\w.-]+)+/g));

/** Names of the code in its errors. A plain word is in many branches; a name of the code has a capital or an underscore inside. */
export const namesIn = (output: string): Set<string> => new Set(complaints(output).join("\n").match(/\w{8,}/g)?.filter((word) => /[a-z\d][A-Z]|\w_\w/.test(word)));

/** Names that every failure of a tool prints, whatever failed. */
const GENERIC = /(Error|Exception|Warning)$|^CMake/;

/**
 * What names a failure wherever it is met: the names the check gave it, else its
 * error lines that name something of the code, without the numbers in them.
 */
export function causesOf({ output, failing }: { output: string; failing?: readonly string[] }): string[] {
  if (failing !== undefined) return [...new Set(failing)];
  const telling = complaints(output).filter((line) => [...namesIn(line)].some((name) => !GENERIC.test(name)));
  return [...new Set(telling.map((line) => line.trim().replace(/\d+/g, "#").slice(0, 300)))].slice(0, 20);
}
