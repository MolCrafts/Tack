import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "@rstest/core";
import { workerPrompt } from "../../packages/spur/src/core/prompt.js";
import { createRoleStore, roleForPhase } from "../../packages/spur/src/roles.js";
import { RunBoard } from "../../packages/spur/src/runs.js";
import { spurRequest } from "../../packages/spur/src/web.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "spur-roles-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("spur role configuration", () => {
  test("maps Spur phases to the five canonical roles", () => {
    expect(roleForPhase("Census")).toBe("census");
    expect(roleForPhase("Chief")).toBe("chief");
    expect(roleForPhase("Lead")).toBe("lead");
    expect(roleForPhase("Implement")).toBe("worker");
    expect(roleForPhase("Deliver")).toBe("worker");
    expect(roleForPhase("Review")).toBe("reviewer");
    expect(roleForPhase("Other")).toBeUndefined();
  });

  test("persists provider, effort, prompt and skills across reloads and resets cleanly", () => {
    const file = join(tempDir(), "roles.json");
    const store = createRoleStore(file);
    expect(store.list().map((r) => r.id)).toEqual(["census", "chief", "lead", "worker", "reviewer"]);

    store.update("worker", {
      provider: "claude",
      effort: "xhigh",
      prompt: "Always run focused unit tests before committing.",
      skills: ["molq", "judicious", "molq", "  "],
    });

    const reloaded = createRoleStore(file);
    const worker = reloaded.get("worker");
    expect(worker.provider).toBe("claude");
    expect(worker.effort).toBe("xhigh");
    expect(worker.prompt).toBe("Always run focused unit tests before committing.");
    expect(worker.skills).toEqual(["molq", "judicious"]);
    expect(worker.customized).toBe(true);

    reloaded.update("worker", { reset: true });
    const reset = createRoleStore(file).get("worker");
    expect(reset.provider).toBe("");
    expect(reset.effort).toBe("medium");
    expect(reset.prompt).toBe("");
    expect(reset.skills).toEqual([]);
    expect(reset.customized).toBe(false);
  });

  test("injects custom role instructions and skills into workerPrompt", () => {
    const out = workerPrompt(
      { prompt: "Base prompt", worktree: true },
      { prompt: "Prefer minimal diffs.", skills: ["molq", "cuda-profiler"] },
    );
    expect(out).toContain("## ROLE INSTRUCTIONS\n\nPrefer minimal diffs.");
    expect(out).toContain("## ROLE SKILLS\n\nLoad and follow these skills when relevant: molq, cuda-profiler.");
    expect(out).toContain("Work only in the worktree");
  });

  test("exposes roles via GET and updates via POST action=role", async () => {
    const file = join(tempDir(), "roles.json");
    const roles = createRoleStore(file);
    const board = new RunBoard();
    const deps = {
      workflows: { board, run: () => { throw new Error("unused"); } },
      provider: "codex",
      get: () => ({ list: () => ["codex", "rein"] }),
      roles,
      skills: () => [{ id: "molq", description: "Submit HPC jobs" }],
    };

    const getRes = await spurRequest(deps, new Request("http://localhost/api/tack/spur"));
    expect(getRes.status).toBe(200);
    const listed = (await getRes.json()) as { roles: { id: string }[]; skills: { id: string }[] };
    expect(listed.roles).toHaveLength(5);
    expect(listed.skills).toEqual([{ id: "molq", description: "Submit HPC jobs" }]);

    const postRes = await spurRequest(
      deps,
      new Request("http://localhost/api/tack/spur", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "role", role: "reviewer", provider: "rein", effort: "xhigh", prompt: "Verify edge cases.", skills: ["molq"] }),
      }),
    );
    expect(postRes.status).toBe(200);
    const updated = (await postRes.json()) as { roles: { id: string; provider: string; effort: string; prompt: string; skills: string[] }[] };
    const reviewer = updated.roles.find((r) => r.id === "reviewer")!;
    expect(reviewer.provider).toBe("rein");
    expect(reviewer.effort).toBe("xhigh");
    expect(reviewer.prompt).toBe("Verify edge cases.");
    expect(reviewer.skills).toEqual(["molq"]);
  });
});
