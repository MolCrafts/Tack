/**
 * JSON-RPC 2.0 over newline-delimited JSON on a child's stdio: requests with
 * correlated responses, notifications both ways, and requests from the peer
 * answered by one handler. Tack's only transport to Codex.
 */
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export type Params = Record<string, unknown>;

export interface RpcHandlers {
  notification(method: string, params: Params): void;
  /** Answer a request of the peer; a throw becomes an error response. */
  request(method: string, params: Params): unknown;
  /** Told once, when the connection is over. */
  closed(error: Error): void;
}

export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A request is only accepted by its answer, so one this late means a hung server, not a slow model. */
const REQUEST_TIMEOUT_MS = 120_000;
/** The owner of the process knows how it exited; its reason is given this long to arrive before "closed its output". */
const EXIT_REASON_MS = 1000;

export class LineRpc {
  private next = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private tail = "";
  private over?: Error;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly handlers: RpcHandlers,
  ) {
    const decoder = new StringDecoder("utf8");
    // Split on "\n" only: readline also breaks at U+2028/U+2029, which JSON may carry unescaped inside a string.
    input.on("data", (chunk: Buffer) => {
      const [head = "", ...lines] = decoder.write(chunk).split("\n");
      this.tail += head;
      for (const line of lines) {
        const complete = this.tail;
        this.tail = line;
        this.receive(complete);
      }
    });
    input.once("close", () => {
      this.receive(this.tail);
      setTimeout(() => this.fail(new Error("the peer closed its output")), EXIT_REASON_MS).unref();
    });
    // A peer that dies mid-write breaks the pipe (EPIPE). Unhandled, that event would end the whole host
    // process; the peer's exit already fails what is pending.
    input.on("error", () => {});
    output.on("error", () => {});
  }

  /** Why the connection is over, once it is. */
  get closed(): Error | undefined {
    return this.over;
  }

  request<T = unknown>(method: string, params: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.over !== undefined) return Promise.reject(this.over);
    const { signal, timeoutMs = REQUEST_TIMEOUT_MS } = options;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    const id = this.next++;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve, reject });
    const timer = setTimeout(() => reject(new Error(`${method}: no answer within ${timeoutMs / 1000} s`)), timeoutMs);
    const onAbort = (): void => reject(abortReason(signal!));
    signal?.addEventListener("abort", onAbort, { once: true });
    this.write({ id, method, params });
    return promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.pending.delete(id);
    }) as Promise<T>;
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  /** End the connection: reject everything pending; later requests fail at once. */
  fail(error: Error): void {
    if (this.over !== undefined) return;
    this.over = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.handlers.closed(error);
  }

  private write(message: object): void {
    if (this.over === undefined && this.output.writable) this.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private receive(line: string): void {
    let message: { id?: number | string; method?: string; params?: Params; result?: unknown; error?: { code: number; message: string; data?: unknown } } | null;
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return; // blank, or not a frame
    }
    if (message === null || typeof message !== "object") return;
    const { id, method, params = {} } = message;
    if (method !== undefined && id !== undefined) {
      try {
        this.write({ id, result: this.handlers.request(method, params) });
      } catch (error) {
        this.write({ id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } });
      }
      return;
    }
    if (method !== undefined) {
      this.handlers.notification(method, params);
      return;
    }
    const waiter = this.pending.get(id as number);
    if (message.error !== undefined) waiter?.reject(new RpcError(message.error.message, message.error.code, message.error.data));
    else waiter?.resolve(message.result);
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/** `pending`, or the abort of `signal`, whichever comes first. */
export async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal, onAbort?: () => void): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  const listener = (): void => {
    onAbort?.();
    aborted.reject(abortReason(signal));
  };
  signal.addEventListener("abort", listener, { once: true });
  try {
    if (signal.aborted) listener();
    return await Promise.race([pending, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", listener);
  }
}
