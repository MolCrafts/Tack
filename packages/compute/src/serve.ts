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
  /** Whether a submission of ours is on its way through the service: it is given more time then. */
  busy?: () => boolean;
  /** Between two looks at a service that answers. */
  everyMs?: number;
}

/** Looks in a row that a service we started may leave unanswered before it is ended: one slow answer on a loaded machine is no hang. */
const MISSES = 3;
/** The same while a submission is on its way: ending the service leaves its outcome unknown. */
const MISSES_BUSY = 20;

export class MolqServe {
  private child: ChildProcess | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private misses = 0;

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
    const answered = await answers(config);
    this.misses = answered ? 0 : this.misses + 1;
    if (answered || this.stopped) return;
    // Only a service of our own is ended; somebody else's keeps its address, and ours then ends by itself.
    if (this.child !== undefined && this.misses < (this.deps.busy?.() === true ? MISSES_BUSY : MISSES)) return;
    this.child?.kill();
    this.misses = 0;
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
