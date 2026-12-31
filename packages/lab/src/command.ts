/**
 * `tack lab plan …`: the molab Plans of the workspace enclosing the current
 * directory, through the same operations the agent's `lab_plan_*` tools run.
 * It writes the files itself, so it needs no `tack web`.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PlanError, type PlanSummary, type PlanView } from "./plan.js";
import { directoryScope, renderResult, runPlanOperation } from "./plugin.js";

interface Context {
  out(text: string): void;
  err(text: string): void;
}

const USAGE = `Usage: tack lab plan <command> [options]

molab Plans of the workspace enclosing the current directory. A Plan is
created once and then grows by appended segments; earlier segments are never
rewritten.

Commands:
  ls                                 every Plan: name, path, host, segments, revision
  show <name>                        the Plan's segments, sources and revision
  create <name> --source <s>... [--body-file <f>|-]
                                     create it (body from the file, or stdin)
  append <name> --title <t> [--body-file <f>|-] [--source <s>...] [--base <rev>]
                                     append the next segment; with --base, refused
                                     (exit 6) when the Plan changed since that revision

Options:
  --host <dir>     folder relative to the workspace root ('.', projects/<p>, …);
                   default: the deepest project, experiment or run containing the
                   current directory
  --by <name>      created_by of what is written (default: $TACK_AGENT_NAME, else tack)
  --json           print JSON; a failure prints {"error":{"code","message"}}

Exit codes: 0 done, 2 bad request, 4 not found, 6 conflict (the current Plan is
in the error, as "current").
`;

const EXIT: Record<PlanError["code"], number> = { "bad-request": 2, "not-found": 4, conflict: 6 };

function bodyOf(file: string | undefined): string {
  return readFileSync(file === undefined || file === "-" ? 0 : file, "utf8");
}

export async function run(argv: readonly string[], ctx: Context): Promise<number> {
  const json = argv.includes("--json");
  const fail = (code: PlanError["code"], message: string, current?: PlanSummary | PlanView): number => {
    if (json) ctx.out(`${JSON.stringify({ error: { code, message, ...(current !== undefined && { current }) } })}\n`);
    else ctx.err(`tack lab: ${message}\n`);
    return EXIT[code];
  };
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    ctx.out(USAGE);
    return 0;
  }
  if (argv[0] !== "plan") return fail("bad-request", `unknown command ${argv[0]}; see tack lab --help`);
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv.slice(1));
  } catch (error) {
    return fail("bad-request", (error as Error).message);
  }
  const { values, positionals } = parsed;
  const [command, name, ...rest] = positionals;
  if (values.help === true || command === undefined) {
    ctx.out(USAGE);
    return 0;
  }
  if (rest.length > 0) return fail("bad-request", `unexpected ${rest.join(" ")}`);
  const operation = { ls: "lab_plan_list", show: "lab_plan_read", create: "lab_plan_create", append: "lab_plan_append" }[command];
  if (operation === undefined) return fail("bad-request", `unknown plan command ${command}; see tack lab --help`);
  if (operation !== "lab_plan_list" && name === undefined) return fail("bad-request", `tack lab plan ${command} needs a Plan name`);
  try {
    const by = values.by ?? (process.env.TACK_AGENT_NAME?.trim() || "tack");
    const scope = directoryScope(process.cwd(), by, process.env.TACK_SESSION_ID?.trim() || undefined);
    const host = values.host === undefined ? {} : { host: values.host };
    const args: Record<string, unknown> =
      operation === "lab_plan_list" ? {}
      : operation === "lab_plan_read" ? { name, ...host }
      : operation === "lab_plan_create" ? { name, ...host, body: bodyOf(values["body-file"]), sources: values.source ?? [] }
      : { name, ...host, title: values.title ?? "", body: bodyOf(values["body-file"]), ...(values.source !== undefined && { sources: values.source }), ...(values.base !== undefined && { base: values.base }) };
    const value = runPlanOperation(operation, args, scope);
    ctx.out(json ? `${JSON.stringify(value, null, 2)}\n` : `${human(operation, value)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof PlanError) return fail(error.code, error.message, error.current);
    return fail("bad-request", (error as Error).message);
  }
}

function parse(args: string[]) {
  return parseArgs({
    args,
    allowPositionals: true,
    options: {
      host: { type: "string" }, by: { type: "string" }, title: { type: "string" }, base: { type: "string" },
      source: { type: "string", multiple: true }, "body-file": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
}

function human(operation: string, value: PlanSummary[] | PlanView): string {
  if (Array.isArray(value)) return value.length === 0 ? "No Plans in this workspace." : value.map((plan) => `${plan.path}  ${plan.problem ?? `${plan.segments} segment(s)  rev ${plan.revision}`}`).join("\n");
  if (operation !== "lab_plan_read") return renderResult(operation, value).split("\n")[0]!;
  const parts = value.segmentList.map((segment) => {
    const meta = [segment.at, segment.by, segment.session].filter(Boolean).join(", ");
    return `── ${segment.n}${meta ? ` (${meta})` : ""}\n${segment.body}`;
  });
  return [`${value.path}  rev ${value.revision}`, ...parts, value.sources.length ? `── sources\n${value.sources.map((source) => `${source.role} ${source.target}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
}
