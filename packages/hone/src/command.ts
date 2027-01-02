/** `tack hone`: start, follow and steer runs from the terminal over `tack web`'s `/api/tack/hone` route. */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, webApi } from "@tack/devkit";
import { speeds } from "./general.js";
import type { SystemScore } from "./types.js";
import { HONE_API } from "./web.js";

const USAGE = `Usage: tack hone <command> [options]

Makes one component faster. Each round one agent removes the bottleneck, or several
try different ways at the same time if it is uncertain which is right, each in its own worktree under .tack/hone/; a
locked verifier judges speed and accuracy; the best version goes on. The
result is the branch hone/<run>/best. Nothing is merged or pushed.

Commands:
  list                          the runs
  start <target> --verifier-dir <dir> --verifier <command> [options]
      --args-file <file>        JSON with any of the arguments of a run; options win
      --goal --oracle --device --notes --base --provider --model --effort <text>
      --profile <command>       tells where the time goes, ours against the reference, before each round
      --agents <n>              most approaches tried at the same time (4)
      --rounds <n> --hours <h>  limits of the run (6 rounds, 24 hours)
      --session <id>            join this session instead of a new one
  status <run>                  where it stands, its versions and newest findings
  pause | resume <run>          between rounds; resume also carries on a run that stopped or ended,
                                with --provider --model --effort --notes --profile <text> for the agents
                                from then on and --rounds <n> for how many there are in all
  finish <run>                  end after this round
  stop <run>                    end now; what the agents were at is kept as patches
  promote <run> <version>       mark a verified version for review`;

const TEXT = ["goal", "oracle", "device", "notes", "base", "provider", "model", "effort", "profile", "session"] as const;
const CHANGE = ["provider", "model", "effort", "notes", "profile", "rounds"] as const;
const COUNT = ["agents", "rounds", "hours"] as const;
const STEER: Record<string, string> = { pause: "pause", resume: "resume", finish: "complete", stop: "stop" };

interface Shown {
  id: string;
  target: string;
  status: string;
  stage: string;
  round: number;
  branch: string;
  bestVersionId?: string;
  settings: { rounds: number };
  agents: { active: number; max: number };
  versions: { id: string; title: string; systems: SystemScore[]; ok: boolean; invalidatedBy?: number; marginPct: number; author: string }[];
  board: { kind: string; agent: string; text: string }[];
}

function show(run: Shown): string {
  return [
    `${run.id}: ${run.status}, ${run.stage}`,
    `round ${run.round} of ${run.settings.rounds}, ${run.agents.active} agents at work, best ${run.bestVersionId ?? "none yet"} on ${run.branch}`,
    ...run.versions.map(({ id, title, systems, ok, invalidatedBy, marginPct, author }) => `  ${id}\t${ok && invalidatedBy === undefined ? speeds(systems) : "refused"}\t${marginPct}%\t${author}\t${title}`),
    ...run.board.slice(0, 8).map(({ kind, agent, text }) => `  [${kind}] ${agent}: ${text}`),
  ].join("\n");
}

export async function run(argv: readonly string[], ctx: CommandContext): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    ctx.out(`${USAGE}\n`);
    return;
  }
  const deps = defaultWebClientDeps();
  const web = await connectWeb(ctx, deps, {
    probe: HONE_API,
    plugin: "@tack/hone",
    start: true,
    cwd: deps.cwd,
  });

  if (sub === "list") {
    const { runs } = (await webApi(deps, web, HONE_API)) as {
      runs: { id: string; target: string; status: string }[];
    };
    if (runs.length === 0) {
      ctx.out("No Hone runs yet.\n");
      return;
    }
    for (const r of runs) ctx.out(`${r.id}\t${r.status}\t${r.target}\n`);
    return;
  }

  if (sub === "status") {
    const id = rest[0];
    if (!id) throw new CommandError("Usage: tack hone status <run>");
    const { run: its } = (await webApi(deps, web, HONE_API, { query: { run: id } })) as { run: Shown };
    ctx.out(`${show(its)}\n`);
    return;
  }

  if (sub in STEER) {
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: sub === "resume" ? Object.fromEntries(CHANGE.map((name) => [name, { type: "string" as const }])) : {} });
    const id = positionals[0];
    if (!id) throw new CommandError(`Usage: tack hone ${sub} <run>`);
    const { run: its } = (await webApi(deps, web, HONE_API, { body: { action: STEER[sub], run: id, ...values, ...(values.rounds !== undefined && { rounds: Number(values.rounds) }) } })) as { run: Shown };
    ctx.out(`${its.id}: ${its.status}, ${its.stage}\n`);
    return;
  }

  if (sub === "promote") {
    const [id, version] = rest;
    if (!id || !version) throw new CommandError("Usage: tack hone promote <run> <version>");
    await webApi(deps, web, HONE_API, { body: { action: "promote", run: id, version } });
    ctx.out(`Promoted ${version} of ${id}.\n`);
    return;
  }

  if (sub === "start") {
    const names = [...TEXT, ...COUNT, "verifier", "verifier-dir", "args-file"];
    const { positionals, values } = parseArgs({ args: rest, allowPositionals: true, options: Object.fromEntries(names.map((name) => [name, { type: "string" as const }])) });
    const given = values as Record<string, string | undefined>;
    const body: Record<string, unknown> = given["args-file"] ? (JSON.parse(readFileSync(given["args-file"], "utf8")) as Record<string, unknown>) : {};
    for (const key of TEXT) if (given[key] !== undefined) body[key] = given[key];
    for (const key of COUNT) if (given[key] !== undefined) body[key] = Number(given[key]);
    if (given.verifier !== undefined) body.verifierCommand = given.verifier;
    if (given["verifier-dir"] !== undefined) body.verifierDir = given["verifier-dir"];
    if (positionals[0] !== undefined) body.target = positionals[0];
    if (!body.target || !body.verifierDir || !body.verifierCommand) throw new CommandError("Usage: tack hone start <target> --verifier-dir <dir> --verifier <command> [options]");
    const { run: its } = (await webApi(deps, web, HONE_API, { body: { workspace: deps.cwd, ...body, action: "run" } })) as { run: Shown };
    ctx.out(`Started ${its.id}. Follow it with: tack hone status ${its.id}\n`);
    return;
  }

  throw new CommandError(`Unknown subcommand "${sub}".\n${USAGE}`);
}
