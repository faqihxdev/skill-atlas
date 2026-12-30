import { describe, expect, it } from "vitest";
import { clearNames, topShift } from "../src/web/features/graph/topRoom.ts";

/** Lane names start at 68 px in the first view, below one row of controls that ends at 52 px. */
const FIRST = { bottom: 52, nudge: 0 };
const TALL = 800;

describe("topShift", () => {
  it("clears the lane names of controls that grew over them, and goes back as they shrink", () => {
    expect(topShift(68, FIRST, 100, TALL)).toBe(44);
    expect(topShift(112, { bottom: 100, nudge: 44 }, 148, TALL)).toBe(48);
    expect(topShift(160, { bottom: 148, nudge: 92 }, 100, TALL)).toBe(-48);
    expect(topShift(112, { bottom: 100, nudge: 44 }, 52, TALL)).toBe(-44);
  });

  it("leaves the map alone when the names are clear, or the owner scrolled them away", () => {
    expect(topShift(200, FIRST, 100, TALL)).toBe(0);
    expect(topShift(20, FIRST, 100, TALL)).toBe(0);
    expect(topShift(-300, FIRST, 100, TALL)).toBe(0);
    expect(topShift(112, { bottom: 100, nudge: 0 }, 52, TALL)).toBe(0);
    expect(topShift(68, FIRST, 52, TALL)).toBe(0);
  });

  it("never takes back so much room that the names go under the controls", () => {
    // Stepping to a card panned the map up by 30 px while it stood 44 px lower.
    expect(topShift(82, { bottom: 100, nudge: 44 }, 52, TALL)).toBe(-18);
    expect(topShift(40, { bottom: 100, nudge: 44 }, 52, TALL)).toBe(0);
  });

  it("stays put on a map too short to spare the room", () => {
    expect(topShift(68, FIRST, 148, 390)).toBe(92);
    expect(topShift(68, FIRST, 148, 220)).toBe(0);
  });
});

describe("clearNames", () => {
  /** One lane along the top of the map and one further down, under three rows of controls. */
  const NAMES = [-40, 460];
  const ROOM = { top: 148, bottom: 784 };
  const card = (y: number, height = 40) => ({ x: 300, y, width: 200, height });

  it("lowers a view until the lane name under the controls clears them", () => {
    const view = { x: 0, y: 168, zoom: 1 };
    expect(clearNames(view, NAMES, card(100), ROOM, 0.5)).toEqual({ x: 0, y: 200, zoom: 1 });
    const further = { x: 0, y: -340, zoom: 1 };
    expect(clearNames(further, NAMES, card(520), ROOM, 0.5)).toEqual({ x: 0, y: -300, zoom: 1 });
  });

  it("zooms out around the cards where lowering alone would push them off the end", () => {
    const view = { x: 0, y: 120, zoom: 0.5 };
    const tall = card(0, 1300);
    const next = clearNames(view, NAMES, tall, ROOM, 0.45);
    expect(next.zoom).toBeCloseTo(0.466, 3);
    expect(next.y + NAMES[0]! * next.zoom).toBeCloseTo(160);
    expect(next.y + 1300 * next.zoom).toBeCloseTo(ROOM.bottom);
    expect(next.x + 400 * next.zoom).toBeCloseTo(400 * view.zoom);
    expect(clearNames(view, NAMES, tall, ROOM, 0.49)).toBe(view);
  });

  it("keeps a view whose names are clear, or out of sight above the map", () => {
    const clear = { x: 0, y: 200, zoom: 1 };
    expect(clearNames(clear, NAMES, card(100), ROOM, 0.5)).toBe(clear);
    const past = { x: 0, y: -100, zoom: 1 };
    expect(clearNames(past, NAMES, card(300), ROOM, 0.5)).toBe(past);
  });
});
