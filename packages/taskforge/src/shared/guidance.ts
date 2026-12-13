/**
 * TaskFoundry's agent-facing guidance, copied verbatim into this package
 * (`guidance/taskfoundry/`, see its PROVENANCE.md): the question-type
 * skillbanks, the stage skills, the shared contracts and the question-type
 * design skill. Nothing here rewrites that text; this module only finds it.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The verbatim TaskFoundry guidance shipped with the plugin. */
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
