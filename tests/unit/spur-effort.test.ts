/** How hard the agents of a step think. */
import { expect, it } from "@rstest/core";
import { effortFor, effortsOf } from "../../packages/spur/src/core/effort.ts";

it("thinks no harder than usual code needs, unless told otherwise", () => {
  const usual = effortsOf(undefined);
  expect(["Census", "Chief", "Lead", "Implement", "Review", "Deliver"].map((phase) => effortFor(phase, usual)).every((one) => one === "medium")).toBe(true);
  const hard = effortsOf({ effort: { code: "xhigh" } });
  expect(["Census", "Chief", "Implement", "Review"].map((phase) => effortFor(phase, hard))).toEqual(["medium", "medium", "xhigh", "xhigh"]);
  expect(effortsOf({ effort: { code: "xhigh" } })).toEqual({ lead: "medium", code: "xhigh" });
  for (const effort of ["high", { code: "hard" }, { writer: "high" }]) expect(() => effortsOf({ effort })).toThrow(/effort is \{"lead"/);
});
