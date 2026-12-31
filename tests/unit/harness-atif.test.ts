/**
 * Which transcript of a record goes to Harbor's converter. Harbor itself is a
 * stub that picks a rollout the way Harbor does: the newest one.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportAtif } from "../../packages/harness/src/atif.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const CODEX = `
import json, os
class T:
    def __init__(self, data): self.data = data
    def to_json_dict(self): return self.data
class Codex:
    def __init__(self, logs_dir, model_name): pass
    def convert_trajectory(self, logs_dir):
        files = sorted(logs_dir.rglob("rollout-*.jsonl"))
        if not files: return None
        meta = json.loads(files[-1].read_text().splitlines()[0])
        return T({"session_id": meta["payload"]["id"], "steps": [1], "beside": (logs_dir / "codex.jsonl").exists()})
`;
const VALIDATOR = `
class TrajectoryValidator:
    def validate(self, path, validate_images): return True
    def get_errors(self): return []
`;

/** A record of a session and its later subagent, a Python that finds the stub, and its own temporary directory. */
function fixture(info?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "tack-atif-test-"));
  dirs.push(dir);
  const put = (path: string, text: string): string => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    return join(dir, path);
  };
  for (const name of ["", "utils/", "agents/", "agents/installed/"]) put(`stub/harbor/${name}__init__.py`, "");
  put("stub/harbor/agents/installed/codex.py", CODEX);
  put("stub/harbor/utils/trajectory_validator.py", VALIDATOR);
  mkdirSync(join(dir, "tmp"));
  const python = put("python", `#!/bin/sh\nshift\nTMPDIR=${dir}/tmp exec python3 -c 'import sys, runpy; sys.path.insert(0, "${dir}/stub"); sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name="__main__")' "$@"\n`);
  chmodSync(python, 0o755);
  const rollout = (time: string, id: string, parent?: string) => put(`record/sessions/2026/12/01/rollout-2026-12-01T${time}-${id}.jsonl`, `${JSON.stringify({ type: "session_meta", payload: { id, ...(parent !== undefined && { parent_thread_id: parent }) } })}\n`);
  rollout("10-00-00", "root");
  rollout("11-00-00", "child", "root");
  put("record/codex.jsonl", "{}\n");
  if (info !== undefined) put("record/session.json", JSON.stringify(info));
  return { dir, run: () => exportAtif(python, "codex", join(dir, "record"), join(dir, "out.json")) };
}

describe("ATIF export", () => {
  it.each([["named in session.json", { session_id: "root" }], ["found by its missing parent", undefined]])("converts the session itself, not its newest subagent: %s", async (_how, info) => {
    const { dir, run } = fixture(info);
    expect(await run()).toMatchObject({ valid: true, steps: 1 });
    expect(JSON.parse(readFileSync(join(dir, "out.json"), "utf8"))).toMatchObject({ session_id: "root", beside: true });
    expect(readdirSync(join(dir, "tmp"))).toEqual([]);
  });

  it("refuses a record whose session has no transcript", async () => {
    expect(await fixture({ session_id: "lost" }).run()).toEqual({ valid: false, errors: ["no transcript of session lost found under sessions/"], steps: 0, out: null });
  });
});
