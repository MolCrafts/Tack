/** The run's own items and nobody else's: its journal and the ledger already say all there is to know. */
import type { Backlog } from "./backlog.js";

export const local: Backlog = {
  name: "local",
  list: async () => [],
  add: async () => undefined,
  claim: async () => true,
  renew: async () => [],
  settle: async () => undefined,
  update: async () => undefined,
  beginCensus: async () => true,
  endCensus: async () => undefined,
  unshown: () => 0,
  show: async () => undefined,
};
