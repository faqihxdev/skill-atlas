import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatAction } from "../src/shared/atlas.ts";
import { useChatStore } from "../src/web/shared/state/chatStore.ts";
import type { AtlasIndex } from "../src/web/shared/utils/atlasIndex.ts";
import { DUR_FAST } from "../src/web/shared/utils/motion.ts";

const executeChatAction = vi.hoisted(() => vi.fn<(action: ChatAction) => void>());

vi.mock("../src/web/shared/state/ui.ts", () => {
  const state: Record<string, unknown> = { chatMinimized: false, mapFocus: null };
  const ui = new Proxy(state, { get: (known, key: string) => known[key] ?? (() => undefined) });
  return { useUi: { getState: () => ui } };
});
vi.mock("../src/web/shared/ui/Toasts.tsx", () => ({
  notify: () => undefined,
  retireUndo: () => undefined,
}));
vi.mock("../src/web/shared/utils/chatActions.ts", () => ({
  executeChatAction,
  snapshotUiState: () => ({}),
}));

const FRAME = 16;
const index = {} as AtlasIndex;

type ServerEvent = [event: "delta" | "action" | "error" | "result", data: unknown];
const delta = (text: string): ServerEvent => ["delta", { text }];
const fit = (label: string): ServerEvent => ["action", { type: "fit_map", label }];

describe("chat stream", () => {
  let page: EventTarget & { hidden: boolean };
  /** Sends the server's events for the newest question, all in one chunk. */
  let stream: (...events: ServerEvent[]) => void;

  const chat = () => useChatStore.getState();
  const reply = () => chat().messages.at(-1);
  const arrive = () => vi.advanceTimersByTimeAsync(0);
  /** The extra millisecond is for the timer that waits out the drawing. */
  const drawFrame = () => vi.advanceTimersByTimeAsync(FRAME + 1);

  beforeEach(() => {
    vi.useFakeTimers();
    page = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("document", page);
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) =>
      setTimeout(() => {
        if (!page.hidden) callback();
      }, FRAME),
    );
    vi.stubGlobal("cancelAnimationFrame", clearTimeout);
    vi.stubGlobal("fetch", () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = (...events) => {
            const text = events.map(
              ([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
            );
            controller.enqueue(new TextEncoder().encode(text.join("")));
          };
        },
      });
      return Promise.resolve(new Response(body));
    });
    executeChatAction.mockReset();
    useChatStore.setState(useChatStore.getInitialState(), true);
  });

  afterEach(() => {
    chat().stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows a burst of text in one update a frame", async () => {
    chat().send("Hello", index);
    const updates = vi.fn<() => void>();
    const unsubscribe = useChatStore.subscribe(updates);
    stream(delta("One, "), delta("two, "), delta("three."));
    await arrive();
    expect(updates).not.toHaveBeenCalled();
    await drawFrame();
    expect(updates).toHaveBeenCalledOnce();
    expect(reply()?.text).toBe("One, two, three.");
    unsubscribe();
  });

  it("runs an action after the text before it, and what follows once that is drawn", async () => {
    const log: string[] = [];
    executeChatAction.mockImplementation((action) => {
      log.push(`${action.label} after "${reply()?.text}"`);
    });
    chat().send("Show me", index);
    stream(delta("One. "), fit("A"), delta("Two. "), fit("B"), delta("Three."));
    await arrive();
    expect(log).toEqual(['A after "One. "']);
    await drawFrame();
    expect(log).toEqual(['A after "One. "', 'B after "One. Two. "']);
    await drawFrame();
    await drawFrame();
    expect(reply()?.text).toBe("One. Two. Three.");
    expect(reply()?.actions?.map((action) => action.label)).toEqual(["A", "B"]);
  });

  it("keeps text that arrived too late to be drawn when a reply is stopped, fails or is cleared", async () => {
    chat().send("Stop", index);
    stream(delta("Half"));
    await arrive();
    chat().stop();
    expect(reply()).toMatchObject({ text: "Half", state: "cancelled" });

    chat().send("Fail", index);
    stream(delta("Some"), ["error", { message: "Claude stopped." }]);
    await arrive();
    expect(reply()).toMatchObject({ text: "Some", state: "error" });

    chat().send("Clear", index);
    stream(delta("Most"));
    await arrive();
    chat().clear();
    expect(chat().messages).toEqual([]);
    expect(chat().lastClosed?.messages.at(-1)).toMatchObject({ text: "Most", state: "cancelled" });
  });

  it("ends on the finished answer and adds nothing to it", async () => {
    chat().send("Hello", index);
    const result = {
      sessionId: "s",
      model: "m",
      answer: "Final.",
      actions: [],
      steps: [],
      seconds: 1,
    };
    stream(delta("Draft"), ["result", result]);
    await arrive();
    await drawFrame();
    expect(reply()).toMatchObject({ text: "Final.", state: "done" });
  });

  it("drops what a stopped reply had left to say", async () => {
    chat().send("First", index);
    stream(delta("Old."), fit("A"), delta(" Late."), fit("B"));
    await arrive();
    chat().send("Second", index);
    stream(delta("New."));
    await drawFrame();
    await drawFrame();
    expect(executeChatAction).toHaveBeenCalledOnce();
    expect(chat().messages.map((message) => message.text)).toEqual([
      "First",
      "Old.",
      "Second",
      "New.",
    ]);
  });

  it("goes on in a hidden tab, which draws no frames", async () => {
    chat().send("Hello", index);
    stream(delta("One. "));
    await arrive();
    page.hidden = true;
    page.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(DUR_FAST);
    expect(reply()?.text).toBe("One. ");
    stream(fit("A"), fit("B"), delta("Two."));
    await vi.advanceTimersByTimeAsync(DUR_FAST);
    expect(executeChatAction).toHaveBeenCalledTimes(2);
    expect(reply()?.text).toBe("One. Two.");
  });
});
