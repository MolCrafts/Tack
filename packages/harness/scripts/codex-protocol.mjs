#!/usr/bin/env node
/**
 * Regenerate `src/codex/protocol/` from the Codex this harness drives.
 *
 * `codex app-server generate-ts` emits the whole app-server protocol; only the
 * transitive closure of the types the Codex harness uses is kept, with import
 * specifiers made ESM-explicit. Run after changing the Codex release:
 *   CODEX_BIN=codex node packages/harness/scripts/codex-protocol.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOTS = [
  "InitializeParams",
  "InitializeResponse",
  "ServerRequest",
  "ServerNotification",
  "v2/ThreadStartParams",
  "v2/ThreadStartResponse",
  "v2/ThreadResumeParams",
  "v2/ThreadResumeResponse",
  "v2/TurnStartParams",
  "v2/TurnStartResponse",
  "v2/TurnInterruptParams",
  "v2/TurnCompletedNotification",
  "v2/ItemStartedNotification",
  "v2/ItemCompletedNotification",
  "v2/ErrorNotification",
  "v2/ThreadTokenUsageUpdatedNotification",
  "ApplyPatchApprovalResponse",
  "ExecCommandApprovalResponse",
  "v2/CommandExecutionRequestApprovalResponse",
  "v2/FileChangeRequestApprovalResponse",
  "v2/PermissionsRequestApprovalResponse",
  "v2/ToolRequestUserInputResponse",
  "v2/McpServerElicitationRequestResponse",
  "v2/DynamicToolCallResponse",
];

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(packageDir, "src", "codex", "protocol");
const codex = process.env.CODEX_BIN ?? "codex";
const version = execFileSync(codex, ["--version"], { encoding: "utf8" }).trim().replace(/^codex-cli\s+/, "");

const generated = mkdtempSync(join(tmpdir(), "codex-protocol-"));
try {
  execFileSync(codex, ["app-server", "generate-ts", "--out", generated], { stdio: "inherit" });
  const keep = new Set();
  const visit = (name) => {
    if (keep.has(name)) return;
    const file = join(generated, `${name}.ts`);
    if (!existsSync(file)) throw new Error(`codex protocol has no type ${name}`);
    keep.add(name);
    for (const match of readFileSync(file, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
      visit(relative(generated, resolve(dirname(file), match[1])));
    }
  };
  ROOTS.forEach(visit);
  rmSync(out, { recursive: true, force: true });
  for (const name of [...keep].sort()) {
    const target = join(out, `${name}.ts`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(generated, `${name}.ts`), "utf8").replace(/from "(\.{1,2}\/[^"]+)"/g, 'from "$1.js"'));
  }
  writeFileSync(join(out, "VERSION"), `${version}\n`);
  console.log(`codex ${version}: kept ${keep.size} protocol types in ${relative(process.cwd(), out)}`);
} finally {
  rmSync(generated, { recursive: true, force: true });
}
