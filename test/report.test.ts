import { afterEach, describe, expect, it, vi } from "vitest";
import { isBenignBrowserError, reportUnhandledErrors } from "../src/web/shared/api/report.ts";

describe("browser error reporting", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("identifies benign ResizeObserver loop notices and keeps real errors", () => {
    expect(
      isBenignBrowserError("ResizeObserver loop completed with undelivered notifications."),
    ).toBe(true);
    expect(
      isBenignBrowserError(
        new Error("ResizeObserver loop completed with undelivered notifications"),
      ),
    ).toBe(true);
    expect(isBenignBrowserError("ResizeObserver loop limit exceeded")).toBe(true);
    expect(isBenignBrowserError(new Error("ResizeObserver is not defined"))).toBe(false);
    expect(isBenignBrowserError(new TypeError("Cannot read properties of null"))).toBe(false);
  });

  it("ignores benign ResizeObserver window errors without calling /api/client-errors", () => {
    const listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: (event: Record<string, unknown>) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    });

    reportUnhandledErrors();
    const onError = listeners.get("error")?.[0];
    const onRejection = listeners.get("unhandledrejection")?.[0];
    expect(onError).toBeDefined();
    expect(onRejection).toBeDefined();

    onError?.({
      error: null,
      message: "ResizeObserver loop completed with undelivered notifications.",
    });
    onError?.({
      error: new Error("ResizeObserver loop limit exceeded"),
      message: "Script error.",
    });
    expect(fetchMock).not.toHaveBeenCalled();

    onError?.({
      error: new Error("Unexpected failure"),
      message: "Unexpected failure",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      operation: "page",
      message: "Unexpected failure",
    });

    onRejection?.({ reason: new Error("Unhandled async failure") });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
