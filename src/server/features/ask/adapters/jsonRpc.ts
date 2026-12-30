import { z } from "zod";

/** An error to send back for a request the other side made, or one it sent us. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export const METHOD_NOT_FOUND = -32601;

const messageSchema = z.object({
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .object({ code: z.number(), message: z.string(), data: z.unknown().optional() })
    .optional(),
});

interface Handlers {
  onNotification: (method: string, params: unknown) => void;
  /** Answers a request the CLI makes; throw an `RpcError` to refuse it. */
  onRequest: (method: string, params: unknown) => Promise<unknown>;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * A JSON-RPC 2.0 peer over newline-delimited JSON. Codex's app-server leaves out the `jsonrpc`
 * member, so whether it is written is a choice; it is never required on what comes in.
 */
export class JsonRpcPeer {
  private readonly write: (line: string) => void;
  private readonly handlers: Handlers;
  private readonly tagged: boolean;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private failure: Error | null = null;

  constructor(write: (line: string) => void, handlers: Handlers, options: { tagged: boolean }) {
    this.write = write;
    this.handlers = handlers;
    this.tagged = options.tagged;
  }

  private send(message: Record<string, unknown>): void {
    this.write(JSON.stringify(this.tagged ? { jsonrpc: "2.0", ...message } : message));
  }

  /** Feeds one line from the CLI's stdout. Returns false when it is not a JSON-RPC message. */
  handleLine(line: string): boolean {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return false;
    }
    const parsed = messageSchema.safeParse(raw);
    if (!parsed.success) return false;
    const message = parsed.data;
    if (message.method !== undefined) {
      if (message.id === undefined || message.id === null) {
        this.handlers.onNotification(message.method, message.params);
        return true;
      }
      const id = message.id;
      this.handlers.onRequest(message.method, message.params).then(
        (result) => this.send({ id, result: result ?? null }),
        (error: unknown) => {
          const rpc =
            error instanceof RpcError
              ? error
              : new RpcError(-32603, "The client could not do that.");
          this.send({
            id,
            error: {
              code: rpc.code,
              message: rpc.message,
              ...(rpc.data === undefined ? {} : { data: rpc.data }),
            },
          });
        },
      );
      return true;
    }
    if (typeof message.id !== "number") return true;
    const waiting = this.pending.get(message.id);
    if (!waiting) return true;
    this.pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) {
      waiting.reject(new RpcError(message.error.code, message.error.message, message.error.data));
    } else {
      waiting.resolve(message.result);
    }
    return true;
  }

  request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} got no answer in ${timeoutMs / 1000} s`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.failure) this.send({ method, params });
  }

  /** Rejects every request still waiting, and every later one, with `error`. */
  fail(error: Error): void {
    this.failure ??= error;
    for (const [id, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.reject(this.failure);
      this.pending.delete(id);
    }
  }
}
