import type * as z from "zod/mini";
import type { clientErrorSchema } from "../../../shared/atlas.ts";

const LIMIT = 20;
const BENIGN_RESIZE_OBSERVER =
  /^ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)\.?$/i;
let sent = 0;

/**
 * Browsers emit this benign notification on `window` when a ResizeObserver updates layout in the
 * same frame; the spec delivers remaining observations on the next frame, so it is not a failure.
 */
export function isBenignBrowserError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return BENIGN_RESIZE_OBSERVER.test(message.trim());
}

/** Sends a browser failure to the server's log, since nobody reads the browser's console. */
export function reportError(operation: string, error: unknown): void {
  if (sent >= LIMIT) return;
  sent += 1;
  const { message, stack = "" } = error instanceof Error ? error : new Error(String(error));
  const body: z.infer<typeof clientErrorSchema> = {
    operation,
    message: message.slice(0, 1000),
    stack: stack.slice(0, 4000),
  };
  void fetch("/api/client-errors", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Skill-Atlas": "1" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {
    // The server is down, and the page already says so.
  });
}

export function reportUnhandledErrors(): void {
  window.addEventListener("error", (event) => {
    if (isBenignBrowserError(event.error) || isBenignBrowserError(event.message)) return;
    reportError("page", event.error ?? event.message);
  });
  window.addEventListener("unhandledrejection", (event) => reportError("promise", event.reason));
}
