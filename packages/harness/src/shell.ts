/** One POSIX shell line for a headless run, for job systems that take a command string. */

export function quote(value: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

export function shellLine(run: {
  argv: readonly string[];
  env: Record<string, string>;
  stdin: string;
  stdout: string;
  stderr: string;
  mkdir: readonly string[];
  /** Lines run before the CLI, e.g. exporting one variable under another name. */
  prelude?: readonly string[];
}): string {
  const parts = [
    ...run.mkdir.map((dir) => `mkdir -p ${quote(dir)}`),
    ...Object.entries(run.env).map(([key, value]) => `export ${key}=${quote(value)}`),
    ...(run.prelude ?? []),
    `exec ${run.argv.map(quote).join(" ")} < ${quote(run.stdin)} > ${quote(run.stdout)} 2> ${quote(run.stderr)}`,
  ];
  return parts.join(" && ");
}
