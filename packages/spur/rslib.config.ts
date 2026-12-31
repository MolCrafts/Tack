import { execFileSync } from "node:child_process";
import { defineConfig } from "@rslib/core";

// A packaged copy or a dirty build cannot prove that a chief change is running.
function revision(): string | null {
  try {
    const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const head = git("rev-parse", "HEAD");
    return git("status", "--porcelain", "--untracked-files=all", "--", ".") || git("rev-parse", "HEAD") !== head ? null : head;
  } catch {
    return null;
  }
}

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024", bundle: false, dts: false }],
  source: { define: { __SPUR_REVISION__: JSON.stringify(revision()) }, entry: { index: ["./src/**/*.ts"] } },
  output: { target: "node", distPath: { root: "./lib" }, externals: [/^@deepseek-ai\//, /^@tack\//] },
});
