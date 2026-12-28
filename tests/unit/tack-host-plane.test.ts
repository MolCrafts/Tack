/**
 * The short runtime boots behind Tack's own commands: they keep the caller's
 * result and exit code, see the same composition as a real boot (with the
 * home's patch), and repair a profile an older Tack made.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { closeHostPlane } from "../../packages/tack/src/runtime/boot.js";
import { parseDumpRows, spawnTack } from "../helpers.js";

const scratch = () => mkdtempSync(join(tmpdir(), "tack-host-"));

describe("closing a host-plane boot", () => {
  it("warns about a close that fails or takes too long, and never ends the process", async () => {
    const warned: string[] = [];
    const warn = (line: string) => void warned.push(line);
    await closeHostPlane(async () => {}, warn);
    expect(warned).toEqual([]);
    await closeHostPlane(() => Promise.reject(new Error("db is locked")), warn);
    await closeHostPlane(() => new Promise(() => {}), warn, 10);
    expect(warned).toEqual([expect.stringContaining("did not close cleanly: db is locked"), expect.stringContaining("did not close within")]);
  });

  it("keeps the exit code of the command when a service of the profile fails to close", async () => {
    const home = scratch();
    const plugin = join(home, "stuck.mjs");
    // Holds the process open and refuses to close; a forced end used to turn the command's failure into exit 0.
    writeFileSync(plugin, `export const name = "stuck";\nexport function apply(ctx) { const timer = setInterval(() => {}, 1000); ctx.effect(() => () => { throw new Error("stuck"); }); void timer; }\n`);
    writeFileSync(join(home, "cordis.patch.yml"), `- insert:\n    - id: stuck\n      name: ${JSON.stringify(plugin)}\n`);
    const failed = await spawnTack(["model", "list", "no-such-provider"], { home });
    expect([failed.code, failed.stderr]).toEqual([1, expect.stringContaining("no-such-provider")]);
    const fine = await spawnTack(["auth", "status"], { home });
    expect(fine.code).toBe(0);
  });
});

describe("one composition", () => {
  it("applies the home's patch wherever a profile is composed", async () => {
    const home = scratch();
    writeFileSync(join(home, "cordis.patch.yml"), "- id: agent-loop\n  disabled: true\n- insert:\n    - id: from-home\n      name: '@tack/lab'\n      disabled: true\n");
    const dump = await spawnTack(["doctor", "--dump-config"], { home });
    expect(parseDumpRows(dump.stdout).map((row) => row.id)).toContain("from-home");
    const rows = async (at: string) => Number(/(\d+) rows/.exec((await spawnTack(["doctor"], { home: at })).stdout)![1]);
    expect(await rows(home)).toBe(await rows(scratch()) + 1);
  });

  it("drops a retired bundle from the profile's manifest without a word", async () => {
    const home = scratch();
    await spawnTack(["doctor"], { home });
    const path = join(home, "profiles", "default", "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as { dsh: { profile: { bundles: string[] } } };
    const add = (name: string) => writeFileSync(path, JSON.stringify({ ...manifest, dsh: { ...manifest.dsh, profile: { ...manifest.dsh.profile, bundles: [...manifest.dsh.profile.bundles, name] } } }));
    add("@tack/workflows");
    const run = await spawnTack(["doctor", "--dump-config"], { home });
    expect(run.stderr).not.toContain("workflows");
    expect(readFileSync(path, "utf8")).not.toContain("workflows");
    add("their-plugin");
    const theirs = await spawnTack(["doctor", "--tools"], { home });
    expect([theirs.code, theirs.stderr]).toEqual([0, expect.stringContaining('skipping profile bundle "their-plugin"')]);
  });
});
