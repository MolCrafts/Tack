import { describe, expect, it } from "@rstest/core";
import { settleTurn } from "../../packages/codex/src/run.js";
import { dropOptionalNulls, strictSchema } from "../../packages/codex/src/strict-schema.js";

// The shape autodev's stage schema has: required status/summary, optional fields, an enum, nested arrays of objects.
const schema = {
  type: "object",
  required: ["status", "backends"],
  properties: {
    status: { type: "string", enum: ["green", "red"] },
    commit: { type: "string" },
    backends: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" }, t_s: { type: "number" } } } },
  },
};

describe("Codex strict output schema", () => {
  it("closes every object, requires every property and makes the optional ones nullable", () => {
    expect(strictSchema(schema)).toEqual({
      type: "object",
      required: ["status", "commit", "backends"],
      additionalProperties: false,
      properties: {
        status: { type: "string", enum: ["green", "red"] },
        commit: { type: ["string", "null"] },
        backends: {
          type: "array",
          items: { type: "object", required: ["name", "t_s"], additionalProperties: false, properties: { name: { type: "string" }, t_s: { type: ["number", "null"] } } },
        },
      },
    });
    expect(strictSchema({ type: "object", properties: { mode: { type: "string", enum: ["a"] } } })).toMatchObject({ properties: { mode: { type: ["string", "null"], enum: ["a", null] } } });
  });

  it("drops the nulls of optional properties from the answer, keeping required ones", () => {
    const answer = { status: "green", commit: null, backends: [{ name: "cpu", t_s: null }, { name: "cuda", t_s: 1.5 }] };
    expect(dropOptionalNulls(answer, schema)).toEqual({ status: "green", backends: [{ name: "cpu" }, { name: "cuda", t_s: 1.5 }] });
    expect(settleTurn({ status: "completed", answer: JSON.stringify(answer) }, undefined, [], true, schema)).toMatchObject({
      structured: { status: "green", backends: [{ name: "cpu" }, { name: "cuda", t_s: 1.5 }] },
      stopReason: "completed",
    });
  });
});
