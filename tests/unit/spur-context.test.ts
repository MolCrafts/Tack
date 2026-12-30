/** What an agent of the spur loop knows before it begins: the item, the brief of its area, and what the agents before it handed on. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "@rstest/core";
import { Briefs, PART_LIMIT } from "../../packages/spur/src/loop/briefs.ts";
import { handedOver } from "../../packages/spur/src/loop/handover.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { happy, ITEM, runSpur } from "../spur-loop.ts";

const dirs: string[] = [];
const temporary = () => {
  const dir = mkdtempSync(join(tmpdir(), "spur-context-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const hand = (path: string, shows: string, decided = "", open = "", test = "") => ({ files: [{ path, shows }], decided, open, test });
const HF = [{ id: "HF", name: "Hartree-Fock" }];

describe("what each agent of an item is told", () => {
  const brief = { area: "HF", code: "hf.cpp holds build_jk()", oracle: "pyscf/scf/hf.py", conventions: "density fitting everywhere, for speed", pitfalls: "openmp nested loops hang", commands: "ctest -R hf" };
  const run = () =>
    runSpur(
      { max_waves: 1, backends: ["cpu"], areas: HF, optimize_rounds: 1 },
      happy(
        {
          census: () => ({ gaps_remaining: 1, items: [{ ...ITEM, area: "HF", rationale: "users ask for it", entry_point: "run mp2.toml" }], summary: "", briefs: [brief] }),
          research: () => ({ status: "ok", algorithm: "DF", oracle_files: "f", plan: "p", handover: hand("src/df.cpp:10-40", "fit(int n)", "took DF, not RI-J: half the cost") }),
          impl: () => ({ status: "green", summary: "", worktree_path: "/w/df", branch: "spur/df-mp2", handover: hand("src/mp2.cpp:1-90", "mp2_energy()", "", "limits of n untested", "ctest -R mp2") }),
        },
      ),
    );
  const prompts = async () => {
    const { calls } = await run();
    return (prefix: string) => calls.find(({ label }) => label.startsWith(prefix))!.prompt;
  };

  it("who mends a mistake and who reviews it look for the same mistake in the code around it", async () => {
    const prompt = await prompts();
    expect(prompt("impl-")).toContain("MEND THE MISTAKE, NOT THE ONE PLACE");
    expect(prompt("review-")).toContain("THE SAME MISTAKE AGAIN");
    expect(prompt("review-")).toContain("The acceptance gives examples of a rule, not the whole of it");
  });

  it("an author gets the item, the brief, and what the agents before it handed on", async () => {
    const prompt = await prompts();
    for (const step of ["research-", "impl-"]) {
      expect(prompt(step)).toContain('"rationale":"users ask for it"');
      expect(prompt(step)).toContain('"acceptance":"E within 1e-8"');
      expect(prompt(step)).toContain("density fitting everywhere");
    }
    expect(prompt("research-")).not.toContain("HANDOVER from");
    expect(prompt("impl-")).toContain("- src/df.cpp:10-40: fit(int n)");
    expect(prompt("impl-")).toContain("took DF, not RI-J");
    for (const step of ["simplify-", "optimize-"]) {
      expect(prompt(step)).toContain("src/df.cpp:10-40");
      expect(prompt(step)).toContain("src/mp2.cpp:1-90: mp2_energy()");
      expect(prompt(step)).toContain("limits of n untested");
    }
  });

  it("whoever judges the work gets the facts, and nothing of what the authors thought", async () => {
    const prompt = await prompts();
    for (const step of ["review-", "verify-"]) {
      expect(prompt(step)).toContain("hf.cpp holds build_jk()");
      expect(prompt(step)).toContain("ctest -R hf");
      for (const thought of ["density fitting everywhere", "openmp nested loops", "took DF, not RI-J", "limits of n untested", "HANDOVER from"]) expect(prompt(step)).not.toContain(thought);
    }
  });

  it("the agent that keeps the ledger hears what was learnt, and what it writes is there for the next item", async () => {
    const cwd = temporary();
    const { calls } = await runSpur(
      { max_waves: 1, backends: ["cpu"], areas: HF, optimize_rounds: 0 },
      happy({
        census: () => ({ gaps_remaining: 1, items: [{ ...ITEM, area: "HF" }], summary: "", briefs: [brief] }),
        impl: () => ({ status: "green", summary: "", worktree_path: "/w/df", branch: "spur/df-mp2", handover: hand("a.cpp", "f()", "no openmp here") }),
        ledger: () => ({ status: "ok", summary: "", briefs: [{ area: "HF", pitfalls: "openmp hangs in df.cpp, too" }] }),
      }),
      { cwd },
    );
    expect(calls.find(({ label }) => label === "ledger-w1")!.prompt).toContain('"decided":"no openmp here"');
    const next = new Briefs(HF, join(cwd, ".tack", "spur", "areas"));
    expect(next.text("HF")).toContain("openmp hangs in df.cpp, too");
    expect(next.text("HF")).toContain("hf.cpp holds build_jk()");
    expect(next.missing()).toEqual([]);
  });

  it("without areas the target has one brief, which every item gets", async () => {
    const { calls } = await runSpur({ target: "My Code", max_waves: 1, backends: ["cpu"] }, happy({ census: () => ({ gaps_remaining: 1, items: [ITEM], summary: "", briefs: [{ area: "whatever", code: "all in main.c" }] }) }));
    expect(calls.find(({ label }) => label === "census-w1")!.prompt).toContain("those of my-code yet");
    expect(calls.find(({ label }) => label.startsWith("impl-"))!.prompt).toContain("AREA BRIEF of my-code");
  });
});

describe("what was handed on", () => {
  it("comes from the journal, of every attempt and also after the run was carried on", () => {
    const dir = temporary();
    const journal = Journal.open("one", { dir });
    journal.write({ e: "answer", key: "a/0/impl-a", value: { status: "red", handover: hand("x.c", "stale") } });
    journal.write({ e: "answer", key: "ab/0/impl-ab", value: { status: "red", handover: hand("y.c", "of another item") } });
    journal.write({ e: "answer", key: "a/1/impl-a", value: { status: "green", handover: hand("x.c", "new") } });
    journal.write({ e: "answer", key: "a/1/review-a", value: { problems: [] } });
    journal.close();
    const later = Journal.open("two", { dir, from: "one" });
    expect(later.handovers("a").map(({ step, files }) => [step, files[0]!.shows])).toEqual([["impl-a", "stale"], ["impl-a", "new"]]);
    later.close();
  });

  it("names a file once, as the last one who read it saw it, and says nothing where nothing was handed on", () => {
    const text = handedOver([{ ...hand("x.c", "stale"), step: "research-a" }, { ...hand("x.c", "new", "", "", "make t"), step: "impl-a" }]);
    expect(text).toContain("- x.c: new");
    expect(text).not.toContain("stale");
    expect(text).toContain("impl-a: quickest test: make t");
    expect(handedOver([])).toBe("");
  });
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
});
