/**
 * Every row whose package was reviewed as `disable` (DeepSeek accounts,
 * telemetry, feedback, log upload) is off in every profile Tack makes, by a
 * plain `true`: an expression could switch one on again under another name.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { PROFILE_TEMPLATES } from "../../packages/tack/src/runtime/dsh.js";
import { readClosureFile } from "../../scripts/runtime-closure.ts";
import { parseDumpRows, spawnTack } from "../helpers.js";

const disabled = Object.entries(readClosureFile().packages).filter(([, review]) => review.decision === "disable").map(([name]) => name);

describe("DeepSeek product policy", () => {
  for (const profile of Object.keys(PROFILE_TEMPLATES)) {
    it(`is off in the ${profile} profile, without a warning`, async () => {
      const home = mkdtempSync(join(tmpdir(), "tack-rows-"));
      const [dump, doctor] = await Promise.all([
        spawnTack(["doctor", "--dump-config", "--profile", profile], { home }),
        spawnTack(["doctor", "--profile", profile], { home: mkdtempSync(join(tmpdir(), "tack-rows-")) }),
      ]);
      expect([dump.code, dump.stderr]).toEqual([0, ""]);
      const rows = parseDumpRows(dump.stdout).filter((row) => disabled.some((name) => row.name === name || row.name?.startsWith(`${name}/`)));
      expect(rows.length).toBeGreaterThan(5);
      expect(rows.filter((row) => row.disabled !== "true").map((row) => row.id)).toEqual([]);
      expect([doctor.code, doctor.stdout]).toEqual([0, expect.stringContaining("required rows present")]);
      expect(doctor.stderr).not.toMatch(/warn|error/iu);
    });
  }
});
