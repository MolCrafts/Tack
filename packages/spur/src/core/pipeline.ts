/** Ordered strategies. Without `pipeline` a run is the classic workflow. */
export type StrategyName = "dev" | "opt";
export type Pipeline = ["dev"] | ["opt"] | ["dev", "opt"];

export function parsePipeline(input: unknown): Pipeline {
  if (Array.isArray(input)) {
    if (input.length === 1 && input[0] === "dev") return ["dev"];
    if (input.length === 1 && input[0] === "opt") return ["opt"];
    if (input.length === 2 && input[0] === "dev" && input[1] === "opt") return ["dev", "opt"];
  }
  throw new Error('pipeline must be ["dev"], ["opt"] or ["dev","opt"]');
}

export function stages(pipeline: Pipeline, review: boolean, restore = false) {
  return [
    ...(restore
      ? ["Restore"]
      : [
          "Discovery",
          "Research",
          ...(pipeline[0] === "dev" ? ["Dev", "Verify feature"] : []),
          ...(pipeline.at(-1) === "opt" ? ["Baseline", "Profile", "Opt"] : []),
        ]),
    "Verify",
    ...(review ? ["Review", "Revise"] : []),
    "Delivery",
    "Summary",
  ].map((title) => ({ title }));
}

export interface Decision {
  phase: string;
  prompt: string;
  schema: Record<string, unknown>;
  /** Rein decides, and not an agent of Spur. */
  by?: "rein";
}
export type Decide = (request: Decision) => Promise<unknown>;

export function fields(...keys: string[]) {
  return {
    type: "object",
    additionalProperties: false,
    required: keys,
    properties: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
  };
}
