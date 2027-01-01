/**
 * `tack hone`: start, inspect, and promote single-component optimization runs
 * from the terminal over `tack web`'s `/api/tack/hone` route.
 */
import { parseArgs } from "node:util";
import { type CommandContext, CommandError, connectWeb, defaultWebClientDeps, webApi } from "@tack/devkit";
import { HONE_API } from "./web.js";

const USAGE = `Usage: tack hone <command> [options]

Single-component iterative performance optimization (frontier, shared board, immutable verifier).

Commands:
  list                                  list Hone optimization runs
  start <target> [--goal <text>] [--oracle <name>] [--agents <n>] [--verifier <cmd>] [--baseline <ratio>]
                                        start a new Hone run
  status <run-id>                       show frontier best and status for a run
  promote <run-id> <version-id>         promote a verified frontier version for @tack/rein audit`;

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
      runs: { id: string; target: string; status: string; bestScore: number }[];
    };
    if (runs.length === 0) {
      ctx.out("No Hone runs yet.\n");
      return;
    }
    for (const r of runs) ctx.out(`${r.id}\t${r.status}\t${r.bestScore.toFixed(2)}x\t${r.target}\n`);
    return;
  }

  if (sub === "status") {
    const id = rest[0];
    if (!id) throw new CommandError("Usage: tack hone status <run-id>");
    const { run } = (await webApi(deps, web, HONE_API, { query: { run: id } })) as {
      run: { id: string; target: string; status: string; bestScore: number; baselineScore: number; versions: unknown[] };
    };
    ctx.out(
      `${run.id} (${run.target}): ${run.status}, best ${run.bestScore.toFixed(2)}x (baseline ${run.baselineScore.toFixed(2)}x), ${run.versions.length} versions\n`,
    );
    return;
  }

  if (sub === "promote") {
    const [id, version] = rest;
    if (!id || !version) throw new CommandError("Usage: tack hone promote <run-id> <version-id>");
    await webApi(deps, web, HONE_API, { body: { action: "promote", run: id, version } });
    ctx.out(`Promoted ${version} on ${id} for @tack/rein audit.\n`);
    return;
  }

  if (sub === "start") {
    const parsed = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        goal: { type: "string" },
        oracle: { type: "string" },
        agents: { type: "string" },
        verifier: { type: "string" },
        baseline: { type: "string" },
      },
    });
    const target = parsed.positionals[0];
    if (!target) throw new CommandError("Usage: tack hone start <target> [options]");
    const result = (await webApi(deps, web, HONE_API, {
      body: {
        action: "run",
        target,
        workspace: deps.cwd,
        goal: parsed.values.goal,
        oracle: parsed.values.oracle,
        agents: parsed.values.agents ? Number(parsed.values.agents) : undefined,
        verifierCommand: parsed.values.verifier,
        baselineScore: parsed.values.baseline ? Number(parsed.values.baseline) : undefined,
      },
    })) as { runId: string };
    ctx.out(`Started Hone run ${result.runId}\n`);
    return;
  }

  throw new CommandError(`Unknown subcommand "${sub}".\n${USAGE}`);
}
