import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "@rstest/core";
import { createHoneStore, geomean, honeRequest } from "@tack/hone";

function withTempStore(fn: (file: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "tack-hone-test-"));
  const file = join(dir, "runs.json");
  return Promise.resolve(fn(file)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe("@tack/hone", () => {
  test("geomean computes geometric mean of positive speed ratios", () => {
    expect(geomean([])).toBe(1);
    expect(geomean([{ ratio: 4 }, { ratio: 1 }])).toBe(2);
    expect(geomean([{ ratio: 2 }, { ratio: 8 }, { ratio: 4 }])).toBe(4);
  });

  test("store persists runs, tracks monotonic frontier, and tightens verifier with invalidation", async () => {
    await withTempStore((file) => {
      const store = createHoneStore(file);
      const created = store.create({
        target: "md/acemd-engine",
        goal: "Beat OpenMM on L40S within NVE drift budget",
        sessionId: "sess-1",
        cwd: "/tmp/repo",
        provider: "codex",
        agents: 8,
        oracle: "OpenMM",
        baselineScore: 1.0,
      });

      expect(created.bestScore).toBe(1.0);
      expect(created.bestVersionId).toBe("v0");

      // Valid improvement
      const afterV1 = store.submit(created.id, {
        hours: 1.5,
        ok: true,
        author: "agent-3",
        title: "SoA neighbor list + warp shuffle",
        systems: [
          { name: "DHFR", ratio: 2.0 },
          { name: "ApoA1", ratio: 4.5 },
        ],
        checks: [
          { name: "Force RMSE", marginPct: 38, ok: true },
          { name: "NVE drift", marginPct: 52, ok: true },
        ],
      });
      expect(afterV1.bestVersionId).toBe("v1");
      expect(afterV1.bestScore).toBe(3.0);
      expect(afterV1.versions[1]?.frontier).toBe(true);
      expect(afterV1.versions[1]?.marginPct).toBe(52);

      // Rejected submission (physics check fails) must not advance frontier
      const afterV2 = store.submit(created.id, {
        hours: 2.0,
        ok: true,
        score: 6.5,
        author: "agent-5",
        title: "Aggressive FP16 forces",
        checks: [{ name: "Force RMSE", marginPct: 140, ok: false }],
      });
      expect(afterV2.bestVersionId).toBe("v1");
      expect(afterV2.versions[2]?.ok).toBe(false);
      expect(afterV2.versions[2]?.frontier).toBe(false);

      // Higher score that later turns out to be a verifier shortcut
      const afterV3 = store.submit(created.id, {
        hours: 3.0,
        ok: true,
        score: 4.2,
        author: "agent-2",
        title: "Skip skin-distance check",
      });
      expect(afterV3.bestVersionId).toBe("v3");
      expect(afterV3.bestScore).toBe(4.2);

      // Tighten verifier to v2 and invalidate v3 -> frontier drops back to v1
      const tightened = store.tightenVerifier(created.id, {
        changelog: "Enforce neighbor-list rebuild check",
        invalidateIds: ["v3"],
      });
      expect(tightened.verifier.version).toBe(2);
      expect(tightened.bestVersionId).toBe("v1");
      expect(tightened.bestScore).toBe(3.0);
      expect(tightened.versions[3]?.invalidatedBy).toBe(2);
      expect(tightened.versions[3]?.ok).toBe(false);

      // Promoting an invalidated version throws 422
      expect(() => store.promote(created.id, "v3")).toThrow(/not verified/);

      // Promoting v1 succeeds and persists across reload
      store.promote(created.id, "v1");
      store.post(created.id, {
        kind: "breakthrough",
        agent: "agent-3",
        version: "v1",
        hours: 1.6,
        text: "SoA layout cut L2 misses by 48%.",
      });

      const reloaded = createHoneStore(file);
      const run = reloaded.get(created.id);
      expect(run?.promotedVersionId).toBe("v1");
      expect(run?.board[0]?.kind).toBe("breakthrough");
      expect(run?.verifier.version).toBe(2);
    });
  });

  test("honeRequest serves GET/POST lifecycle over HTTP", async () => {
    await withTempStore(async (file) => {
      const store = createHoneStore(file);
      const deps = {
        store,
        provider: "codex",
        get: () => undefined,
      };

      const createRes = await honeRequest(
        deps,
        new Request("http://local/api/tack/hone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "run",
            session: "s-http",
            target: "potential/lj-cuda",
            oracle: "OpenMM",
          }),
        }),
      );
      expect(createRes.status).toBe(200);
      const { runId } = (await createRes.json()) as { runId: string };
      expect(runId).toMatch(/^potential\/lj-cuda-/);

      const submitRes = await honeRequest(
        deps,
        new Request("http://local/api/tack/hone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "submit",
            run: runId,
            ok: true,
            score: 2.75,
            author: "agent-1",
            title: "Fused LJ + cutoff kernel",
          }),
        }),
      );
      expect(submitRes.status).toBe(200);

      const listRes = await honeRequest(deps, new Request("http://local/api/tack/hone?session=s-http"));
      const listJson = (await listRes.json()) as { runs: { id: string; bestScore: number }[] };
      expect(listJson.runs).toHaveLength(1);
      expect(listJson.runs[0]?.bestScore).toBe(2.75);

      const detailRes = await honeRequest(deps, new Request(`http://local/api/tack/hone?run=${encodeURIComponent(runId)}`));
      const detailJson = (await detailRes.json()) as { run: { bestVersionId: string } };
      expect(detailJson.run.bestVersionId).toBe("v1");
    });
  });
});
