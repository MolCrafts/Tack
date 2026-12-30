/** What is told by program instead of by an agent: additions of two branches at one place, and whose failure an output speaks of. */
import { describe, expect, it } from "@rstest/core";
import { joinAdditions } from "../../packages/spur/src/loop/additions.ts";
import { causesOf } from "../../packages/spur/src/loop/complaints.ts";

const conflict = (ours: string[], base: string[], theirs: string[]) => ["before", "<<<<<<< HEAD", ...ours, "||||||| 1a2b", ...base, "=======", ...theirs, ">>>>>>> spur/b", "after", ""].join("\n");

describe("joining what two branches added", () => {
  it("keeps both additions, the target's first", () => {
    expect(joinAdditions(conflict(["a", "b"], [], ["c"]))).toBe("before\na\nb\nc\nafter\n");
  });

  it("keeps one of two that say the same, and the larger when it holds the other", () => {
    expect(joinAdditions(conflict(["a"], [], ["a"]))).toBe("before\na\nafter\n");
    expect(joinAdditions(conflict(["a", "c"], [], ["a", "b", "c"]))).toBe("before\na\nb\nc\nafter\n");
  });

  it("leaves to an agent what is more than two additions", () => {
    // A line that was there was changed.
    expect(joinAdditions(conflict(["a"], ["old"], ["b"]))).toBeUndefined();
    // Two versions of one function.
    expect(joinAdditions(conflict(["def f():", "  return 1"], [], ["def f():", "  return 2"]))).toBeUndefined();
    // Text that has a marker of its own, no conflict at all, one that does not end.
    expect(joinAdditions(conflict(["Title", "======="], [], ["b"]))).toBeUndefined();
    expect(joinAdditions("a\nb\n")).toBeUndefined();
    expect(joinAdditions("<<<<<<< HEAD\na\n||||||| x\n=======\nb\n")).toBeUndefined();
    // Brackets alone are no sign of one thing written twice.
    expect(joinAdditions(conflict(["{", "a", "}"], [], ["{", "b", "}"]))).toBe("before\n{\na\n}\n{\nb\n}\nafter\n");
  });
});

describe("what names a failure", () => {
  it("is the name the check gave it, else its error lines without their numbers", () => {
    expect(causesOf({ output: "x", failing: ["t1", "t1", "t2"] })).toEqual(["t1", "t2"]);
    const said = (line: number) => causesOf({ output: `building\nbind.cpp:${line}: error: function 'bind_potentials' has cognitive complexity of ${line} (threshold 50)\n` });
    expect(said(51)).toHaveLength(1);
    expect(said(51)).toEqual(said(62));
  });

  it("is not what a tool says about any failure", () => {
    expect(causesOf({ output: "make: *** [CMakeFiles/x] Error 1\ncollect2: error: ld returned 1 exit status\nAssertionError: 3 != 4\nninja: build stopped: subcommand failed." })).toEqual([]);
  });
});
