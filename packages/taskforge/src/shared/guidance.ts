/**
 * The flow's agent-facing guidance (`guidance/flow/`): the question-type
 * skillbanks, the stage skills, the shared contracts and the question-type
 * design skill. This module only finds it.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The guidance shipped with the plugin, or the directory TACK_TASKFORGE_GUIDANCE_DIR names. */
export function guidanceRoot(): string {
  const override = process.env.TACK_TASKFORGE_GUIDANCE_DIR;
  if (override !== undefined && override !== "" && existsSync(override)) return override;
  // src/shared/ and lib/ both sit below the package root.
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 4; depth++) {
    const candidate = join(dir, "guidance", "flow");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  throw new Error("the plugin's guidance/flow directory is missing");
}
