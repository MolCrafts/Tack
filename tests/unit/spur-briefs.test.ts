/** The brief of an area: what is known about its code, kept in one file so that no agent looks for it again. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import { Briefs, PART_LIMIT } from "../../packages/spur/src/loop/briefs.ts";
import { happy, ITEM, runSpur } from "../spur-loop.ts";

const HF = [{ id: "HF", name: "Hartree-Fock" }];
const dirs: string[] = [];
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "spur-briefs-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the brief of an area", () => {
  it("keeps the parts nobody changed, and headings inside a part", () => {
    const dir = join(temporary(), "areas");
    new Briefs(HF, dir).put([{ area: "HF", code: "a.c\n## inner\nb.c", commands: "make" }]);
    new Briefs(HF, dir).put([{ area: "HF", commands: "make -j" }]);
    const text = new Briefs(HF, dir).text("HF");
    expect(text).toContain("a.c\n### inner\nb.c");
    expect(text).toContain("make -j");
    expect(readFileSync(join(dir, "HF.md"), "utf8")).toMatch(/^# Hartree-Fock\n/);
  });

  it("is cut at a line where it is too long, and says so; an unknown area is refused", () => {
    const dir = join(temporary(), "areas");
    const briefs = new Briefs([...HF, { id: "MP2", name: "MP2" }], dir);
    const said = briefs.put([{ area: "HF", code: `${"x".repeat(PART_LIMIT - 10)}\n${"y".repeat(100)}` }, { area: "../x", code: "z" }]);
    expect(said).toHaveLength(2);
    expect(briefs.text("HF")).not.toContain("yy");
    expect(existsSync(join(dir, "..", "x.md"))).toBe(false);
    expect(briefs.missing()).toEqual(["MP2"]);
    expect(briefs.text(undefined)).toBe("");
  });

  it("without areas the target has one brief, which every item gets", async () => {
    const { calls } = await runSpur({ target: "My Code", max_waves: 1, backends: ["cpu"] }, happy({ census: () => ({ gaps_remaining: 1, items: [ITEM], summary: "", briefs: [{ area: "whatever", code: "all in main.c" }] }) }));
    expect(calls.find(({ label }) => label === "census-w1")!.prompt).toContain("those of my-code yet");
    expect(calls.find(({ label }) => label.startsWith("impl-"))!.prompt).toContain("AREA BRIEF of my-code");
  });
});
