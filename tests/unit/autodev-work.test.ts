/** The items' work directories: in one place, and gone with the item. */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearWork, type Ended, remoteScript } from "../../packages/autodev/src/loop/work.ts";
import { happy, runAutodev } from "../autodev-loop.ts";

const molq = { command: "molq --config /h/molq.json", cluster: "lavas" };

describe("autodev work directories", () => {
  it("tells every worker one directory per item, and clears it here and on the build machine once the item ended", async () => {
    const cleared: Ended[] = [];
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1, backends: ["cpu"], compute: { enabled: false }, build_slots: { cluster: "testbox" } }, happy(), { clear: async (ended) => void cleared.push(ended) });
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(cleared).toEqual([{ root: "/tmp/tack-work/engine", slugs: ["df-mp2"], cluster: "testbox" }]);
    const { prompt } = run.calls.find((c) => c.label.startsWith("impl-df-mp2"))!;
    expect(prompt).toContain("goes in /tmp/tack-work/engine/<slug>/ and nowhere else");
    expect(prompt).toContain("never a file per case");
  });

  it("goes on when a directory cannot be removed", async () => {
    const run = await runAutodev({ optimize_rounds: 0, max_waves: 1 }, happy(), { clear: () => Promise.reject(new Error("busy")) });
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.logs.join("\n")).toContain("work directories stay for now: Error: busy");
  });

  it("removes only directories of named items, by one molq job on the build machine", async () => {
    const repo = mkdtempSync(join(tmpdir(), "work-"));
    for (const slug of ["mp2", "ccsd"]) mkdirSync(join(repo, ".tack", "tmp", slug), { recursive: true });
    const jobs: string[] = [];
    const clear = clearWork(repo, molq, async (command) => void jobs.push(command));
    await clear({ root: "/tmp/tack-work/unit-test-none", slugs: ["mp2", "..", "a b", "$(x)"], cluster: "testbox" });
    expect([existsSync(join(repo, ".tack/tmp/mp2")), existsSync(join(repo, ".tack/tmp/ccsd"))]).toEqual([false, true]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toContain(`molq --config /h/molq.json job submit testbox --project-root '${join(repo, ".tack")}'`);
    expect(jobs[0]).toContain("rm -rf -- /tmp/tack-work/unit-test-none/mp2; ");
    await clear({ root: "/tmp", slugs: ["mp2"], cluster: "testbox" });
    await clear({ root: "/tmp/tack-work/..", slugs: ["mp2"], cluster: "testbox" });
    expect(jobs).toHaveLength(1);
  });

  it("has the build machine drop what nothing changed in for two days, and nothing younger", () => {
    const root = mkdtempSync(join(tmpdir(), "work-"));
    mkdirSync(join(root, "run", "young"), { recursive: true });
    mkdirSync(join(root, "run", "done"), { recursive: true });
    writeFileSync(join(root, "run", "young", "x"), "x");
    execFileSync("bash", ["-c", remoteScript("/tmp/tack-work/run", ["done"]).replaceAll("/tmp/tack-work", root)]);
    expect([existsSync(join(root, "run", "young", "x")), existsSync(join(root, "run", "done"))]).toEqual([true, false]);
  });
});
