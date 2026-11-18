/**
 * The `@molcrafts/dsh-taskforge` row config. taskforge is the host adapter for
 * TaskFoundry (spec §6): it runs TaskFoundry's stage CLIs, wisehub and the
 * Lavas blind service; it judges nothing itself.
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface TaskforgeConfig {
  /** Plugin-private runtime directory (alarm spool, queue adapter). */
  stateDir: string;
  /** How often queued blind-completion notifications are delivered (seconds). */
  notifySeconds: number;
  taskfoundry: {
    /** TaskFoundry checkout (pinned commit); its stage CLIs run from this directory. */
    root: string;
    /** Python >= 3.11 that runs TaskFoundry. */
    python: string;
  };
  wisehub: { bin: string };
  blind: {
    /** `taskfoundry-lavas` executable (the Stage04 execution service on Lavas). */
    bin: string;
    /** Its service config JSON. */
    config?: string;
  };
  /** Offer `paper_ingest` / `paper_claims` (paper-core) as investigation tools. */
  paperTools: boolean;
  /** Longest a synchronous CLI call may run. */
  timeoutSeconds: number;
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value !== "" ? value : fallback;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function parseConfig(raw: unknown): TaskforgeConfig {
  const c = obj(raw);
  const tf = obj(c.taskfoundry);
  const wh = obj(c.wisehub);
  const blind = obj(c.blind);
  const timeout = typeof c.timeoutSeconds === "number" && c.timeoutSeconds > 0 ? c.timeoutSeconds : 900;
  return {
    stateDir: resolve(str(c.stateDir, join(homedir(), ".local", "state", "taskforge"))),
    notifySeconds: typeof c.notifySeconds === "number" && c.notifySeconds > 0 ? c.notifySeconds : 15,
    taskfoundry: { root: resolve(str(tf.root, "TaskFoundry")), python: str(tf.python, "python3") },
    wisehub: { bin: str(wh.bin, "wisehub") },
    blind: { bin: str(blind.bin, "taskfoundry-lavas"), ...(typeof blind.config === "string" && { config: resolve(blind.config) }) },
    paperTools: c.paperTools !== false,
    timeoutSeconds: timeout,
  };
}
