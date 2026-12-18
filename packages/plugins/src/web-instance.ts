/**
 * `tack-web-instance`: lets local clients reach this `tack web` without
 * pasting its launch link. Once the listener is up, the process writes
 * `$TACK_HOME/web/instances/<pid>.json` (mode 600: it carries the launch
 * link, which is the owner's credential) and removes it when it stops.
 * `tack agent`, `tack mcp serve` and the plugin commands log in with it when
 * no saved login answers (`@tack/devkit`, `discoverWeb`).
 */
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "tack-web-instance";

export interface WebInstanceConfig {
  /** The Tack home (default: DSH_HOME, else TACK_HOME, else ~/.tack). */
  home?: string;
}

interface Services {
  connection: { authenticatedUrl(base: string): string };
  webApp: { getAdvertisedUrl(): string };
  effect(execute: () => () => void, label?: string): void;
  logger?: { warn(message: string): void };
}

interface Context {
  // Asked for when the web host provides them, so a host-plane boot (no web app) loads this row quietly.
  inject(names: ("connection" | "webApp")[], callback: (ctx: Services) => void): unknown;
}

/** The instance file of a process. */
export const instancePath = (home: string, pid: number): string => join(home, "web", "instances", `${pid}.json`);

export function apply(root: Context, config: WebInstanceConfig = {}): void {
  root.inject(["connection", "webApp"], (ctx) => serve(ctx, config));
}

function serve(ctx: Services, config: WebInstanceConfig): void {
  const home = config.home ?? (process.env.DSH_HOME?.trim() || process.env.TACK_HOME?.trim() || join(homedir(), ".tack"));
  const path = instancePath(home, process.pid);
  ctx.effect(() => {
    let timer: NodeJS.Timeout | undefined;
    let tries = 0;
    const write = (): void => {
      let origin: string;
      try {
        origin = new URL(ctx.webApp.getAdvertisedUrl()).origin;
      } catch {
        // The listener has not bound its port yet.
        if (++tries < 240) timer = setTimeout(write, 500);
        else ctx.logger?.warn("tack-web-instance: the web listener never reported its URL; local clients need `tack agent login`");
        return;
      }
      const record = { version: 1, pid: process.pid, origin, launchUrl: ctx.connection.authenticatedUrl(`${origin}/`), cwd: process.cwd(), startedAt: new Date().toISOString() };
      mkdirSync(join(home, "web", "instances"), { recursive: true, mode: 0o700 });
      const temporary = `${path}.tmp`;
      writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    };
    write();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      rmSync(path, { force: true });
    };
  }, "tack-web-instance: instance file");
}
