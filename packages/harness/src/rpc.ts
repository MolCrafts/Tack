/**
 * JSON-RPC 2.0 over newline-delimited JSON on a child's stdio: requests with
 * correlated responses, notifications both ways, and requests from the peer
 * answered by one handler. The harness layer's only transport to Codex.
 */
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Params = Record<string, unknown>;

export class LineRpc {
  private next = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }>();
  private notificationHandler: (method: string, params: Params) => void = () => {};
  private requestHandler: (method: string, params: Params) => Promise<unknown> = async (method) => {
    throw new RpcError(`unsupported request ${method}`, -32601);
  };
  private closed?: Error;

  constructor(
    input: Readable,
    private readonly output: Writable,
  ) {
    const lines = createInterface({ input, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    lines.on("close", () => this.fail(new Error("peer closed its output")));
  }

  onNotification(handler: (method: string, params: Params) => void): void {
    this.notificationHandler = handler;
  }

  onRequest(handler: (method: string, params: Params) => Promise<unknown>): void {
    this.requestHandler = handler;
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closed !== undefined) return Promise.reject(this.closed);
    const id = this.next++;
    const pending = Promise.withResolvers<unknown>();
    this.pending.set(id, { resolve: pending.resolve, reject: pending.reject, method });
    this.write({ jsonrpc: "2.0", id, method, params });
    return pending.promise as Promise<T>;
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: "2.0", method, ...(params !== undefined && { params }) });
  }

  /** Reject everything pending; later requests fail at once. */
  fail(error: Error): void {
    if (this.closed !== undefined) return;
    this.closed = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }

  private write(message: unknown): void {
    if (this.closed !== undefined) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    if (line.trim() === "") return;
    let message: { id?: number | string; method?: string; params?: Params; result?: unknown; error?: { code: number; message: string; data?: unknown } };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return;
    }
    if (message.method !== undefined && message.id !== undefined) {
      const id = message.id;
      this.requestHandler(message.method, message.params ?? {}).then(
        (result) => this.write({ jsonrpc: "2.0", id, result }),
        (error: unknown) =>
          this.write({ jsonrpc: "2.0", id, error: { code: error instanceof RpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } }),
      );
      return;
    }
    if (message.method !== undefined) {
      this.notificationHandler(message.method, message.params ?? {});
      return;
    }
    if (typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (waiter === undefined) return;
    this.pending.delete(message.id);
    if (message.error !== undefined) waiter.reject(new RpcError(`${waiter.method}: ${message.error.message}`, message.error.code, message.error.data));
    else waiter.resolve(message.result);
  }
}
