import { describe, expect, it } from "vitest";
import { sideRoomAt } from "../src/web/features/graph/sideRoom.ts";

const PAD = 36;
/** Three lanes, 1,000 px across at full size. */
const LANES = { x: 0, width: 1000 };
const settled = (width: number) => ({ width, slide: null });

describe("sideRoomAt", () => {
  it("slides a narrower map left over its empty side, and back with the width", () => {
    const view = { x: 225, zoom: 0.44 };
    const narrow = sideRoomAt(view, LANES, settled(760), 360, PAD);
    expect(narrow.x).toBe(PAD);
    const wide = sideRoomAt({ ...view, x: narrow.x }, LANES, narrow.room, 760, PAD);
    expect(wide).toEqual({ x: 225, room: settled(760) });
  });

  it("slides no further than the map narrowed, or than its right side is cut off", () => {
    const view = { x: 300, zoom: 0.44 };
    expect(sideRoomAt(view, LANES, settled(800), 700, PAD).x).toBe(224);
    expect(sideRoomAt(view, LANES, settled(1400), 740, PAD).x).toBe(264);
    expect(sideRoomAt(view, LANES, settled(1400), 780, PAD).x).toBe(300);
  });

  it("starts over from a view the owner moved while it was slid", () => {
    const narrow = sideRoomAt({ x: 225, zoom: 0.44 }, LANES, settled(760), 360, PAD);
    const moved = { x: narrow.x - 50, zoom: 0.44 };
    expect(sideRoomAt(moved, LANES, narrow.room, 760, PAD)).toEqual({
      x: moved.x,
      room: settled(760),
    });
  });
});
