/**
 * Keeps molq's shared service up while `tack web` runs. Where it listens, its
 * token and everything it enforces are in molq's own configuration; Tack only
 * starts `molq serve` when molq does not answer. molq without a shared service
 * always answers, and nothing is started.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import type { ComputeConfig } from "./config.js";

const answers = (config: ComputeConfig) =>
  new Promise<boolean>((done) => {
    execFile(config.molq, ["ping"], { timeout: 10_000 }, (error) => done(error === null));
  });

export interface ServeDeps {
  config: () => ComputeConfig;
  logger: { warn(message: string): void; info?(message: string): void };
  /** Between two looks at a service that answers. */
  everyMs?: number;
}

export class MolqServe {
  private child: ChildProcess | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(private readonly deps: ServeDeps) {}

  /** Settles when the service answers, or when it did not start in ten seconds (it is tried again in the background). */
  async start(): Promise<void> {
    await this.look();
    const next = () => {
      if (this.stopped) return;
      this.timer = setTimeout(() => void this.look().catch((error: unknown) => this.deps.logger.warn(`tack-compute: molq serve: ${String(error)}`)).finally(next), this.deps.everyMs ?? 15_000);
      this.timer.unref?.();
    };
    next();
  }

  private async look(): Promise<void> {
    const config = this.deps.config();
    if ((await answers(config)) || this.stopped) return;
    this.child?.kill();
    const child = spawn(config.molq, ["serve"], { stdio: ["ignore", "ignore", "pipe"] });
    this.child = child;
    let said = "";
    child.stderr.on("data", (text: Buffer) => (said = `${said}${text}`.slice(-2000)));
    child.on("error", (error) => (said = error.message));
    child.on("close", (code) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (!this.stopped) this.deps.logger.warn(`tack-compute: molq serve ended (${code ?? "signal"}): ${said.trim()}`);
    });
    for (let tries = 0; tries < 50 && !this.stopped && this.child === child; tries += 1) {
      if (await answers(config)) return;
      await new Promise((next) => setTimeout(next, 200));
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.child?.kill();
  }
}
