/** The repositories the superagent serves, and what each asks to be watched in its WORKFLOW.md. */
import type { Tracker } from "../tracker/types.js";
import { NO_WATCH, parseWorkflow, type Watch } from "../workflow.js";
import type { Board } from "./board.js";

/** How often the App's installed repositories are listed again. */
const DISCOVERY_MS = 10 * 60_000;
const DISCOVERY_RETRY_MS = 30_000;
/** How often each repository's WORKFLOW.md is read again for its `watch:`. */
const WATCH_MS = 5 * 60_000;

/** What a repository watches that only polling reports, when nothing polls. */
function unpolled(watch: Watch): string | undefined {
  const asked = [...(watch.issues ? ["issues"] : []), ...(watch.pullRequests ? ["pull_requests"] : []), ...(watch.ci.length > 0 ? ["ci"] : [])];
  return asked.length === 0 ? undefined : `WORKFLOW.md watches ${asked.join(", ")}, which only polling reports, and pollIntervalMs is 0`;
}

export class Repositories {
  /** Found through the App's installations (when `repos` is empty). */
  private discovered: string[] | undefined;
  private nextDiscoveryAt = 0;
  /** Each repository's `watch:`, as its WORKFLOW.md last said. */
  private readonly watches = new Map<string, { watch: Watch; at: number; error?: string }>();
  /** Those already warned about (`unpolled`). */
  private readonly warned = new Set<string>();

  constructor(
    private readonly board: Board,
    private readonly tracker: Tracker,
  ) {}

  /** The repositories served: the configured ones, else every one the App is installed on. */
  repos(): string[] {
    return this.board.config.repos.length > 0 ? [...this.board.config.repos] : [...(this.discovered ?? [])];
  }

  async discover(): Promise<void> {
    if (this.board.config.repos.length > 0 || this.tracker.repositories === undefined) return;
    if (this.board.now() < this.nextDiscoveryAt) return;
    try {
      this.discovered = await this.tracker.repositories();
      this.nextDiscoveryAt = this.board.now() + DISCOVERY_MS;
    } catch (error) {
      this.nextDiscoveryAt = this.board.now() + DISCOVERY_RETRY_MS;
      this.board.log("warn", `cannot list the repositories to serve: ${String(error)}`);
    }
  }

  /** What the repository asks to be watched; a WORKFLOW.md that does not parse keeps the last good answer. */
  async watchOf(repo: string): Promise<Watch> {
    const known = this.watches.get(repo);
    if (known !== undefined && this.board.now() - known.at < WATCH_MS) return known.watch;
    try {
      const watch = parseWorkflow(await this.tracker.workflow(repo)).watch;
      this.watches.set(repo, { watch, at: this.board.now() });
      return watch;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.board.log("warn", `${repo}: cannot read what to watch: ${message}`);
      this.watches.set(repo, { watch: known?.watch ?? NO_WATCH, at: this.board.now(), error: message });
      return known?.watch ?? NO_WATCH;
    }
  }

  /** With webhooks alone the App's repositories are still listed, and a `watch:` nothing would report is said once. */
  async withoutPolling(): Promise<void> {
    await this.discover();
    for (const repo of this.repos()) {
      if (this.board.stopped) return;
      const missed = unpolled(await this.watchOf(repo));
      if (missed === undefined || this.warned.has(repo)) continue;
      this.warned.add(repo);
      this.board.log("warn", `${repo}: ${missed}`);
    }
  }

  /** What each repository asks to be watched, as last read; `error` says why it could not be read, or that nothing reports it. */
  watched(): Record<string, Watch & { error?: string }> {
    return Object.fromEntries(this.repos().map((repo) => {
      const known = this.watches.get(repo);
      const error = known?.error ?? (known !== undefined && this.board.config.pollIntervalMs === 0 ? unpolled(known.watch) : undefined);
      return [repo, { ...(known?.watch ?? NO_WATCH), ...(error !== undefined && { error }) }];
    }));
  }
}
