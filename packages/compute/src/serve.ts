/**
 * The one `molq serve` of this machine's Tack. It alone holds the scheduler
 * keys; everything else, agents included, submits with the molq client and
 * `--config $TACK_HOME/molq.json`, which names the service and its token.
 * `tack web` starts it, starts it again when it ends, and leaves it to
 * another `tack web` that already runs it.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { type ComputeConfig, molqEnv } from "./config.js";
import { type MolqRunner, molqRunner } from "./molq.js";

/** The molq settings file that names the service. */
export const servicePath = (config: Pick<ComputeConfig, "home">): string => join(config.home, "molq.json");

/** What an agent's shell needs to use molq here. */
export interface MolqClient {
  /** How every molq command starts. */
  command: string;
  /** Where a job goes, and the image it runs in, when nothing else is said. */
  cluster?: string;
  image?: string;
}

export const molqClient = (config: ComputeConfig): MolqClient => ({
  command: `${config.molq} --config ${servicePath(config)}`,
  ...(config.cluster !== undefined && { cluster: config.cluster }),
  ...(config.defaultImage !== undefined && { image: config.defaultImage }),
});

/** molq through the service. */
export const servedMolq: MolqRunner = (config, args, timeoutMs) => molqRunner(["--config", servicePath(config)])(config, args, timeoutMs);

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer();
    probe.on("error", fail).listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

/** A new address and token, over what the user's own molq settings say. */
async function writeSettings(config: ComputeConfig): Promise<void> {
  const own = join(homedir(), ".molcrafts", "molq", "config.json");
  const settings = existsSync(own) ? (JSON.parse(readFileSync(own, "utf8")) as Record<string, unknown>) : {};
  const port = await freePort();
  const token = randomBytes(24).toString("hex");
  const path = servicePath(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify({ ...settings, serve: { host: "127.0.0.1", port, token }, client: { endpoint: `http://127.0.0.1:${port}`, token } }, null, 2)}\n`, { mode: 0o600 });
  chmodSync(`${path}.tmp`, 0o600);
  renameSync(`${path}.tmp`, path);
}

const answers = (config: ComputeConfig) =>
  new Promise<boolean>((done) => {
    if (!existsSync(servicePath(config))) return done(false);
    execFile(config.molq, ["--config", servicePath(config), "ping"], { timeout: 10_000 }, (error) => done(error === null));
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
    // Nothing registered: nobody submits.
    if (config.cluster === undefined || (await answers(config)) || this.stopped) return;
    this.child?.kill();
    // Its old port may be somebody else's by now, so each start has its own.
    await writeSettings(config);
    if (this.stopped) return;
    const child = spawn(config.molq, ["serve", "--config", servicePath(config)], { env: molqEnv(config), stdio: ["ignore", "ignore", "pipe"] });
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
