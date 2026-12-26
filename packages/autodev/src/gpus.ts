/**
 * How many GPUs a run may use at once. The person who starts it says so, and
 * molq holds every GPU job of the machine to that number (its `gpu_budget`).
 */
export const ASK_GPUS =
  "Ask the person first how many GPUs this run may use at the same time, then start it with that number: gpu_budget for autodev_run, --gpus for tack autodev run, the field in the Autodev panel (args.compute.gpu_budget). Do not guess it. molq's present value is shown by `molq rpc config.get --params '{\"key\":\"gpu_budget\"}'`.";

type Asked = { pipeline?: unknown; compute?: unknown } | undefined;
const computeOf = (args: Asked) => (args?.compute ?? {}) as { enabled?: boolean; gpu_budget?: unknown };

/** The number the person gave; undefined when they were not asked yet. A run without compute, or a pipeline with its own contract, needs none. */
export function gpuBudget(args: Asked): number | "unasked" | "not needed" {
  const { enabled, gpu_budget: given } = computeOf(args);
  if (args?.pipeline !== undefined || enabled === false) return "not needed";
  if (given === undefined) return "unasked";
  if (!Number.isSafeInteger(given) || (given as number) < 0) throw new Error(`compute.gpu_budget must be a whole number of GPUs, 0 or more (got ${JSON.stringify(given)})`);
  return given as number;
}

export const withGpus = <T extends object | undefined>(args: T, gpus: number) => ({ ...args, compute: { ...computeOf(args as Asked), gpu_budget: gpus } });
