import type { FocusEvent, PointerEvent } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { notePointerMove } from "../src/web/features/graph/hoverGuard.ts";
import { useUi } from "../src/web/shared/state/ui.ts";
import { previewHandlers } from "../src/web/shared/utils/mapPreview.ts";
import { lastPointer } from "../src/web/shared/utils/pointer.ts";

const { FakeElement } = vi.hoisted(() => {
  /** A link that has keyboard focus, or only the focus a mouse click leaves. */
  class FakeElement {
    readonly focusVisible: boolean;
    constructor(focusVisible: boolean) {
      this.focusVisible = focusVisible;
    }
    matches(selector: string): boolean {
      return selector === ":focus-visible" && this.focusVisible;
    }
  }
  vi.stubGlobal("HTMLElement", FakeElement);
  // The store reads the address bar, the saved settings and the system's theme as it loads.
  vi.stubGlobal("window", {
    location: { search: "" },
    localStorage: { getItem: () => null, setItem: () => undefined },
    matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
  });
  return { FakeElement };
});

type Link = Required<Exclude<ReturnType<typeof previewHandlers>, Record<string, never>>>;

const link = (...nodeIds: string[]) => previewHandlers(nodeIds, "chat") as Link;

/** Sends the events a browser does, in its order, for a pointer over at most one link at a time. */
class Pointer {
  private over: Link | null = null;
  private x = 0;
  private y = 0;
  private readonly type: "mouse" | "touch";

  constructor(type: "mouse" | "touch" = "mouse") {
    this.type = type;
  }

  /** A real move: the link under the pointer hears of it before the app around it does. */
  move(x: number, y: number, over: Link | null): void {
    this.x = x;
    this.y = y;
    this.cross(over);
    over?.onPointerMove(this.event());
    notePointerMove(x, y);
  }

  /** Content scrolls or shifts and leaves another link under the pointer, which sends no move. */
  slideUnder(over: Link | null): void {
    this.cross(over);
  }

  press(): void {
    this.over?.onPointerDown();
  }

  private cross(over: Link | null): void {
    if (over === this.over) return;
    this.over?.onPointerLeave();
    this.over = over;
    over?.onPointerEnter(this.event());
  }

  private event(): PointerEvent {
    const { type, x, y } = this;
    return { pointerType: type, clientX: x, clientY: y } as unknown as PointerEvent;
  }
}

function focus(target: Link, focusVisible: boolean): void {
  const element = new FakeElement(focusVisible);
  target.onFocus({ target: element, currentTarget: element } as unknown as FocusEvent<never>);
}

const lit = () => useUi.getState().mapPreview?.nodeIds ?? null;
const alpha = link("skill:alpha");
const beta = link("skill:beta");

// Runs first, while the page has yet to see the pointer move.
describe("map previews on a page that just loaded", () => {
  it("lights nothing that slides under the pointer, and lights at once when it first moves", () => {
    expect(lastPointer()).toBeNull();
    const mouse = new Pointer();
    for (const under of [alpha, null, beta]) mouse.slideUnder(under);
    expect(lit()).toBeNull();
    mouse.move(400, 320, alpha);
    expect(lit()).toEqual(["skill:alpha"]);
  });
});

describe("map previews from links", () => {
  let mouse = new Pointer();

  beforeEach(() => {
    mouse = new Pointer();
    mouse.move(400, 300, null);
    useUi.getState().clearMapPreview();
  });

  it("leaves the map alone while links scroll under a resting pointer", () => {
    const updates: unknown[] = [];
    const stop = useUi.subscribe(({ mapPreview }) => updates.push(mapPreview));
    for (const under of [alpha, null, beta, alpha, null]) mouse.slideUnder(under);
    stop();
    expect(updates).toEqual([]);
  });

  it("previews a link the pointer moves onto at once, and clears it as the pointer leaves", () => {
    mouse.move(400, 320, alpha);
    expect(lit()).toEqual(["skill:alpha"]);
    mouse.move(400, 340, beta);
    expect(lit()).toEqual(["skill:beta"]);
    mouse.move(400, 360, null);
    expect(lit()).toBeNull();
  });

  it("clears a preview whose link scrolls away, and lights none of the links that follow", () => {
    mouse.move(400, 320, alpha);
    mouse.slideUnder(beta);
    expect(lit()).toBeNull();
  });

  it("previews the link a scroll stopped on once the pointer moves, not while it trembles", () => {
    mouse.slideUnder(alpha);
    mouse.move(401, 300, alpha);
    expect(lit()).toBeNull();
    mouse.move(402, 300, alpha);
    expect(lit()).toEqual(["skill:alpha"]);
  });

  it("previews nothing more after a press on the link a scroll stopped on", () => {
    mouse.slideUnder(alpha);
    mouse.press();
    mouse.move(410, 300, alpha);
    expect(lit()).toBeNull();
    mouse.move(420, 300, null);
    mouse.move(410, 300, alpha);
    expect(lit()).toEqual(["skill:alpha"]);
  });

  it("previews keyboard focus at once, also as it scrolls links under a resting pointer", () => {
    focus(alpha, true);
    expect(lit()).toEqual(["skill:alpha"]);
    mouse.slideUnder(beta);
    expect(lit()).toEqual(["skill:alpha"]);
    alpha.onBlur();
    expect(lit()).toBeNull();
    focus(alpha, false);
    expect(lit()).toBeNull();
  });

  it("never previews from touch", () => {
    mouse.slideUnder(alpha);
    const finger = new Pointer("touch");
    finger.slideUnder(alpha);
    finger.press();
    finger.move(400, 340, alpha);
    expect(lit()).toBeNull();
  });
});
