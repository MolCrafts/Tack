/** What is told by program instead of by an agent: additions of two branches at one place. */
import { describe, expect, it } from "@rstest/core";
import { joinAdditions } from "../../packages/spur/src/loop/additions.ts";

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
