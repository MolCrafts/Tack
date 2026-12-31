/** Package digests and Python's caches, the task lock, and the configuration's retired key. */
import { describe, expect, it, rs } from "@rstest/core";
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { itemRun, syncItem } from "../../packages/taskforge/src/batch/lab.js";
import { blindTask } from "../../packages/taskforge/src/flow/blind.js";
import { directoryDigest, dropCaches, publishedDigest, stagePackageDigest } from "../../packages/taskforge/src/flow/digest.js";
import { publishFinalize, publishPrepare } from "../../packages/taskforge/src/flow/publish.js";
import { exportTaskAtif } from "../../packages/taskforge/src/index.js";
import { parseConfig } from "../../packages/taskforge/src/shared/config.js";
import { withTaskLock } from "../../packages/taskforge/src/shared/lock.js";
import { readJson, sha256File, writeJson } from "../../packages/taskforge/src/shared/task.js";
import { plannedTask, taskWithPackage, temp } from "../taskforge-fixtures.js";

const cache = (dir: string) => {
  mkdirSync(join(dir, "__pycache__"), { recursive: true });
  writeFileSync(join(dir, "__pycache__", "check.cpython-313.pyc"), "bytecode");
  writeFileSync(join(dir, "old.pyc"), "bytecode");
};

describe("package digests", () => {
  it("know a package by its files without Python's caches, and one recorded with them still", () => {
    const task = taskWithPackage(temp("q-digest-"));
    const root = blindTask(task).packageRoot;
    const clean = stagePackageDigest(root);
    cache(join(root, "tests"));
    expect(stagePackageDigest(root)).toBe(clean);
    const withCaches = directoryDigest(root);
    expect(withCaches).not.toBe(clean);
    expect(publishedDigest(root, clean)).toBe(clean);
    // Stage07 of earlier versions recorded this one.
    expect(publishedDigest(root, withCaches)).toBe(withCaches);
    expect(publishedDigest(root, "another")).toBe(clean);
    const path = join(task, "inputs", "input-manifest.json");
    const manifest = readJson<{ current_package: { sha256: string } }>(path)!;
    writeJson(path, { ...manifest, current_package: { ...manifest.current_package, sha256: withCaches } });
    expect(blindTask(task).packageSha256).toBe(withCaches);
    dropCaches(root);
    expect(readdirSync(join(root, "tests")).sort()).toEqual(["reference.txt", "test.sh"]);
    expect(directoryDigest(root)).toBe(clean);
  });

  it("publish a package whose tests were run since, and deliver it without the caches", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["0"]);
    try {
      await t.run();
      await t.settle();
      await t.decide("evaluation_complete");
      await exportTaskAtif(t.cfg, t.task);
      cache(join(t.root, "tests"));
      const delivery = join(t.dir, "delivery");
      const candidate = join(t.dir, "candidate");
      publishPrepare(t.task, delivery);
      cpSync(t.root, candidate, { recursive: true });
      for (const name of ["instruction_ch.md", "instruction_en.md", "interpretation.md"]) writeFileSync(join(candidate, name), "Sum 1..N.");
      writeJson(join(t.task, "inputs/publish/editorial-review.json"), { decision: "accept", source_package_sha256: t.digest, candidate_package_sha256: stagePackageDigest(candidate), equivalence_review: "same", readability_review: "clear" });
      expect(publishFinalize(t.task, candidate, delivery)).toMatchObject({ signal: "published" });
      expect(existsSync(join(delivery, "problem/tests/__pycache__"))).toBe(false);
    } finally { t.release(); }
  });

  it("take repaired tests without the caches their trial run left", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1"]);
    try {
      await t.run();
      await t.settle();
      const tests = join(t.dir, "fixed");
      cpSync(join(t.root, "tests"), tests, { recursive: true });
      writeFileSync(join(tests, "test.sh"), "# corrected-score");
      cache(tests);
      await t.call("taskforge_solve", { action: "regrade", repair: { tests, reason: "r", reviewer: "x", evidence_id: sha256File(join(t.task, "artifacts/q1/v1/trace/validation/evaluation.json")) } });
      expect(existsSync(join(t.root, "tests/__pycache__"))).toBe(false);
      expect(await t.settle()).toContain("evaluation_complete");
    } finally { t.release(); }
  });
});

describe("the task lock", () => {
  const lockOf = (task: string) => join(task, "inputs", "experience", ".record.lock");
  const locked = (content: string, ageMs = 0) => {
    const task = temp("q-lock-");
    mkdirSync(dirname(lockOf(task)), { recursive: true });
    writeFileSync(lockOf(task), content);
    const at = new Date(Date.now() - ageMs);
    utimesSync(lockOf(task), at, at);
    return task;
  };
  const owner = (pid: number) => JSON.stringify({ pid, host: "", token: "other" });

  it("keeps writers of other processes apart", async () => {
    const task = temp("q-lock-");
    const counter = join(task, "count");
    writeFileSync(counter, "0");
    const module = pathToFileURL(join(process.cwd(), "packages/taskforge/lib/shared/lock.js")).href;
    const script = `import { withTaskLock } from ${JSON.stringify(module)};
      import { readFileSync, writeFileSync } from "node:fs";
      for (let i = 0; i < 40; i++) withTaskLock(${JSON.stringify(task)}, () => {
        const n = Number(readFileSync(${JSON.stringify(counter)}, "utf8"));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        writeFileSync(${JSON.stringify(counter)}, String(n + 1));
      });`;
    await Promise.all([1, 2, 3].map(() => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script])));
    expect(readFileSync(counter, "utf8")).toBe("120");
    expect(existsSync(lockOf(task))).toBe(false);
  });

  it("waits for a living holder, and then says who has it", async () => {
    const { hostname } = await import("node:os");
    const task = locked(JSON.stringify({ pid: process.ppid, host: hostname(), token: "other" }));
    expect(() => withTaskLock(task, () => 1, 100)).toThrow(new RegExp(String(process.ppid)));
    expect(existsSync(lockOf(task))).toBe(true);
  });

  it("takes over from a holder that died, from one long gone, and from the empty file earlier versions left", async () => {
    const { hostname } = await import("node:os");
    expect(withTaskLock(locked(JSON.stringify({ pid: 2 ** 30, host: hostname(), token: "other" })), () => "taken", 1000)).toBe("taken");
    expect(withTaskLock(locked(owner(1), 3600_000), () => "taken", 1000)).toBe("taken");
    expect(withTaskLock(locked("", 60_000), () => "taken", 1000)).toBe("taken");
  });

  it("is released when the work fails, and may be asked for again inside it", () => {
    const task = temp("q-lock-");
    expect(() => withTaskLock(task, () => { throw new Error("no"); })).toThrow("no");
    expect(withTaskLock(task, () => withTaskLock(task, () => "inner"))).toBe("inner");
    expect(existsSync(lockOf(task))).toBe(false);
  });
});

describe("configuration and records", () => {
  it("ignores the retired blindThreshold, and says so", () => {
    const warned = rs.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      expect(parseConfig({ blindThreshold: 0.9 })).not.toHaveProperty("blindThreshold");
      parseConfig({ blindThreshold: 0.9 });
      expect(warned.mock.calls.map(([text]) => String(text))).toEqual([expect.stringContaining("blindThreshold")]);
    } finally { warned.mockRestore(); }
  });

  it("writes the design brief as a note, which it may replace, not as a Plan", () => {
    const dir = temp("q-brief-");
    const task = join(dir, "task");
    mkdirSync(join(task, "inputs", "brief"), { recursive: true });
    const run = itemRun(join(dir, "ws"), "b", "a");
    for (const text of ["# first\n", "# second\n"]) {
      writeFileSync(join(task, "inputs", "brief", "QuestionDesignBrief.md"), text);
      syncItem(run, undefined, task);
    }
    const written = readFileSync(join(run.dir, "knowledges", "design-brief.md"), "utf8");
    expect(written).toContain("class: Note");
    expect(written).toContain("# second");
  });
});
