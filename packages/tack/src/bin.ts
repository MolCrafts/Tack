#!/usr/bin/env node
/** Command-line entry for Tack. */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CommanderError } from "commander";
import { type CommandEntry, coreCommandNames, helpText, type Invocation, parseTackArgs } from "./cli.js";
import { formatVersion, runApp } from "./commands.js";
import { runModelAction, stdio } from "./models.js";
import { runMcpAction } from "./mcp.js";
import { runPluginAction } from "./plugin.js";
import { AgentCommandError, agentExitCode, attachRunOutput, resultExitCode, runAgentAction, usageFailure } from "./agent.js";
import { collectDoctorReport, doctorExitCode, formatDoctorReport } from "./doctor.js";
import { formatCheck, liveProbes, parseTarget, profileTargets, runCheck, type CheckResult, type CheckTarget } from "./check.js";
import { followCodexConfig } from "@tack/codex/sandbox";
import { guardGit, resolveTackHome } from "@tack/devkit";
import { discoverCommands, runPluginCommand } from "./plugin-commands.js";
import { INSTALL_ANCHOR, PROFILE_TEMPLATES, REQUIRED_ROW_IDS, bindHome, loadRuntime, type Runtime } from "./runtime/dsh.js";
import { installTerminalAdapter } from "./terminal.js";

function tackVersion(): string {
  const manifest = resolve(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

/** A closed stdout (`tack ... | head`) ends the command quietly instead of crashing. */
function exitQuietlyOnClosedStdout(): void {
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw error;
  });
}

async function main(): Promise<void> {
  exitQuietlyOnClosedStdout();
  // Before anything starts: whoever commits below does it under the name git is configured with.
  guardGit();
  // A Codex that its owner lets work without a sandbox gets none from Tack either.
  followCodexConfig();
  const tackHome = resolveTackHome();
  bindHome(tackHome);

  // Plugin commands are found from manifests alone; nothing boots to list or parse them.
  const discovered = discoverCommands(tackHome, INSTALL_ANCHOR, coreCommandNames());
  let invocation;
  try {
    invocation = parseTackArgs(process.argv.slice(2), discovered.commands);
  } catch (error) {
    if (error instanceof CommanderError) {
      const usage = error.exitCode === 0 ? undefined : usageFailure(process.argv.slice(2), error.message);
      process.stdout.write(usage?.stdout ?? "");
      process.exitCode = usage?.exitCode ?? error.exitCode;
      return;
    }
    throw error;
  }

  if (invocation.mode === "help") {
    process.stdout.write(helpText(discovered.commands));
    return;
  }

  // `tack <plugin command> ...`: the plugin's own module, in this process; it boots what it needs.
  if (invocation.mode === "command") {
    const { name, args } = invocation;
    const command = discovered.commands.find((entry) => entry.name === name)!;
    try {
      process.exitCode = await runPluginCommand(command, args, {
        home: tackHome,
        tackVersion: tackVersion(),
        command: name,
        out: (text) => void process.stdout.write(text),
        err: (text) => void process.stderr.write(text),
      });
    } catch (error) {
      process.stderr.write(`tack ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  // `tack mcp serve`: Tack as an MCP server on stdio; it reaches `tack web` like `tack agent`, booting no runtime.
  if (invocation.mode === "serve") {
    const { serveMcp } = await import("./serve.js");
    await serveMcp({ home: tackHome, version: tackVersion(), ...(invocation.url !== undefined && { url: invocation.url }) });
    return;
  }

  // `tack agent` and `tack run --attach` talk to a running `tack web` over HTTP; they boot no runtime.
  if (invocation.mode === "agent") {
    try {
      const result = await runAgentAction(invocation, { home: tackHome });
      if (invocation.action === "run") {
        const output = attachRunOutput(result, invocation.json);
        process.stdout.write(output.stdout);
        process.stderr.write(output.stderr);
        process.exitCode = output.exitCode;
      } else {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        process.exitCode = resultExitCode(invocation.action, result);
      }
    } catch (cause) {
      const error = cause instanceof AgentCommandError ? cause : new AgentCommandError("agent/failed", cause instanceof Error ? cause.message : String(cause));
      if (invocation.action === "run" && !invocation.json) process.stderr.write(`tack: ${error.message}\n`);
      else process.stdout.write(JSON.stringify({ error: { code: error.code, message: error.message, ...error.detail } }, null, 2) + "\n");
      process.exitCode = agentExitCode(error);
    }
    return;
  }

  // Tack owns the terminal: runtime lines are relabelled before the runtime loads.
  // `tack run` keeps stdout untouched (it carries the answer or --json events).
  installTerminalAdapter();
  const runtime = await loadRuntime(tackHome);

  try {
    await runCommand(runtime, invocation, tackHome, discovered.commands);
  } catch (error) {
    if (!runtime.isStartupError(error)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  // A service that did not close, or left a timer behind, would hold a finished command open: it ends here with its own code, its output first.
  if (invocation.mode !== "run" && invocation.mode !== "web") process.stdout.write("", () => process.exit());
}

type RuntimeInvocation = Exclude<Invocation, { mode: "help" | "command" | "serve" | "agent" }>;

/** The commands that load the runtime. Each sets `process.exitCode`; only an app that boots owns the process's end. */
async function runCommand(runtime: Runtime, invocation: RuntimeInvocation, tackHome: string, commands: readonly CommandEntry[]): Promise<void> {
  switch (invocation.mode) {
    case "version":
      process.stdout.write(
        formatVersion({ tack: tackVersion(), runtimeName: runtime.name, runtimeVersion: runtime.version }),
      );
      return;
    case "doctor": {
      if (invocation.dumpConfig) {
        process.stdout.write(runtime.renderDump(invocation.profile, []));
        return;
      }
      if (invocation.tools) {
        runtime.ensureProfile(invocation.profile);
        const tools = await runtime.listTools(invocation.profile);
        process.stdout.write(tools.map((tool) => `${tool}\n`).join(""));
        if (tools.length === 0) process.stderr.write(`tack: no tools are registered on the "${invocation.profile}" profile's host plane\n`);
        return;
      }
      const report = await collectDoctorReport(runtime, {
        tackVersion: tackVersion(),
        home: tackHome,
        profile: invocation.profile,
        requiredRowIds: REQUIRED_ROW_IDS,
      });
      process.stdout.write(formatDoctorReport(report));
      process.exitCode = doctorExitCode(report);
      return;
    }
    case "check": {
      let targets: CheckTarget[];
      try {
        targets = invocation.targets.length > 0 ? invocation.targets.map(parseTarget) : profileTargets(runtime.subagentRows(invocation.profile));
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 2;
        return;
      }
      runtime.ensureProfile(invocation.profile);
      const probes = liveProbes(runtime, invocation.profile, invocation.timeoutMs);
      const results: CheckResult[] = [];
      for (const target of targets) {
        const result = await runCheck(target, probes);
        results.push(result);
        if (!invocation.json) process.stdout.write(formatCheck(result));
      }
      if (invocation.json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
      process.exitCode = results.every((result) => result.ok) ? 0 : 1;
      return;
    }
    case "plugin":
      try {
        process.exitCode = await runPluginAction(runtime, invocation, tackVersion(), undefined, commands);
        // Report command declarations that were not admitted (a taken name, a clash between plugins).
        if (invocation.action !== "remove") {
          for (const problem of discoverCommands(tackHome, INSTALL_ANCHOR, coreCommandNames()).problems) process.stderr.write(`tack: warning: ${problem}\n`);
        }
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
      return;
    case "model":
    case "provider":
    case "auth":
      try {
        process.exitCode = await runModelAction(runtime, invocation, Object.keys(PROFILE_TEMPLATES));
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
      return;
    case "mcp":
      try {
        process.exitCode = await runMcpAction(runtime, invocation, stdio);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
      return;
    case "run":
    case "web":
      await runApp(runtime, invocation);
      return;
  }
}

await main();
