/** A single research lead records reservations in the scope's budget Decision.
 * Molab owns dispatch and deduplicates a request key within its run. */
import { z } from "zod";
import type { RunLocator } from "../molab/client.js";
import { runRef } from "../molab/refs.js";
import type { KnowledgeDoc } from "../molab/schemas.js";

const label = z.string().trim().min(1);
const budget = z.strictObject({
  target: label,
  unit: label,
  limit: z.int().positive(),
  reservations: z.array(z.strictObject({
    key: label.max(200),
    run: label,
    amount: z.int().positive(),
  })),
});

export function checkBudget(doc: KnowledgeDoc, at: RunLocator, target: string | undefined, key: string): void {
  if (doc.cls !== "Decision" || doc.fields?.status !== "made") throw new Error("Budget needs a made Decision after user confirmation.");
  let value: unknown;
  try {
    // Molab appends Markdown source links after the narrative.
    value = JSON.parse(doc.body.trim().split("\n", 1)[0]!);
  } catch {
    throw new Error("Start the budget Decision with one line of JSON.");
  }
  const plan = budget.parse(value);
  if (plan.target !== target) throw new Error("Specify the exact approved budget target.");
  const keys = new Set<string>();
  let remaining = plan.limit;
  for (const item of plan.reservations) {
    if (keys.has(item.key)) throw new Error("Duplicate budget reservation key.");
    keys.add(item.key);
    remaining -= item.amount;
    if (remaining < 0) throw new Error(`Reservations exceed the budget of ${plan.limit} ${plan.unit}.`);
  }
  if (!plan.reservations.some((item) => item.key === key && item.run === runRef(at.experiment, at.run))) {
    throw new Error("Missing budget reservation for this request key and run ref.");
  }
}
