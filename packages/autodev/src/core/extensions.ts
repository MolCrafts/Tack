import { codebase, type GapSource } from "../discovery/gaps.js";
import { dev, opt, type Strategy } from "../strategies/patch.js";
import type { StrategyName } from "./pipeline.js";

export const EXTENSIONS_SERVICE = "tackAutodevExtensions";
export interface Selection {
  discovery?: string;
  dev?: string;
  opt?: string;
}

/** Extensions are registered by installed plugins at host startup. They may
 * propose work. Neither the evidence gate nor publication is overridable. */
export class Extensions {
  private readonly gaps = new Map<string, GapSource>([["codebase", codebase]]);
  private readonly implementations = new Map<string, Strategy>([
    ["dev", dev],
    ["opt", opt],
  ]);

  private register<T>(map: Map<string, T>, name: string, value: T) {
    if (!/^[\w.-]+$/.test(name) || map.has(name)) throw new Error("Invalid or duplicate AutoDev extension " + name);
    map.set(name, value);
    return () => {
      if (map.get(name) === value) map.delete(name);
    };
  }
  registerSource(name: string, source: GapSource) {
    return this.register(this.gaps, name, source);
  }
  registerStrategy(name: string, strategy: Strategy) {
    return this.register(this.implementations, name, strategy);
  }

  resolve(selection: Selection = {}) {
    const strategy = (kind: StrategyName) => {
      const found = this.implementations.get(selection[kind] ?? kind);
      if (found?.name !== kind) throw new Error("Missing or incompatible AutoDev strategy " + kind);
      return found;
    };
    const source = this.gaps.get(selection.discovery ?? "codebase");
    if (!source) throw new Error("Unknown AutoDev discovery source");
    return { source, strategies: { dev: strategy("dev"), opt: strategy("opt") } };
  }
}
