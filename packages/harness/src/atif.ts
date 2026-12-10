/**
 * A record directory to ATIF (spec §4.4), by Harbor's own converter for the
 * harness and Harbor's own validator, run as published
 * (`scripts/harbor_atif.py` under a Python that has Harbor installed).
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export const HARBOR_ATIF_SCRIPT = fileURLToPath(new URL("../scripts/harbor_atif.py", import.meta.url));

export interface AtifResult {
  valid: boolean;
  errors: string[];
  steps: number;
  out: string | null;
}

/** Convert `record` (Harbor agent logs layout) to `out` and validate it. `python` must import `harbor`. */
export function exportAtif(python: string, harness: string, record: string, out: string, model?: string): Promise<AtifResult> {
  return new Promise((resolve, reject) => {
    execFile(python, ["-I", HARBOR_ATIF_SCRIPT, harness, record, out, model ?? ""], { maxBuffer: 16 * 1024 * 1024, timeout: 600_000 }, (error, stdout, stderr) => {
      const line = stdout.trim().split("\n").pop() ?? "";
      try {
        resolve(JSON.parse(line) as AtifResult);
      } catch {
        reject(new Error(`ATIF export failed: ${error?.message ?? ""}\n${stderr.slice(-4000)}`));
      }
    });
  });
}
