/** How hard the agents of a step think. */
import { expect, it } from "@rstest/core";
import { effortFor, effortsOf } from "../../packages/autodev/src/core/effort.ts";

it("thinks hard about code and less about leading, unless told otherwise", () => {
  const usual = effortsOf(undefined);
  expect(["Bootstrap", "Census", "Ledger"].map((phase) => effortFor(phase, usual))).toEqual(["medium", "medium", "medium"]);
  expect(["Research", "Implement", "Port", "Review", "Simplify", "Optimize", "Verify", "Deliver", "Summary"].map((phase) => effortFor(phase, usual)).every((one) => one === "high")).toBe(true);
  expect(effortsOf({ effort: { code: "xhigh" } })).toEqual({ lead: "medium", code: "xhigh" });
  for (const effort of ["high", { code: "hard" }, { writer: "high" }]) expect(() => effortsOf({ effort })).toThrow(/effort is \{"lead"/);
});
