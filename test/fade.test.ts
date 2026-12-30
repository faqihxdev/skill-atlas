import { describe, expect, it } from "vitest";
import { fadeOf } from "../src/web/features/graph/fade.ts";

describe("fadeOf", () => {
  it("says what still lifts a dimmed card", () => {
    const dimmed = { dim: true, connected: false, preview: false };
    expect(fadeOf(dimmed)).toBe("full");
    expect(fadeOf({ ...dimmed, connected: true })).toBe("linked");
    expect(fadeOf({ ...dimmed, preview: true })).toBe("preview");
    expect(fadeOf({ ...dimmed, connected: true, preview: true })).toBe("linked preview");
  });

  it("gives a card that is not dimmed no value, so lighting it restyles nothing inside", () => {
    const lit = { dim: false, connected: false, preview: false };
    expect(fadeOf(lit)).toBeUndefined();
    expect(fadeOf({ ...lit, connected: true })).toBeUndefined();
    expect(fadeOf({ ...lit, preview: true })).toBeUndefined();
    expect(fadeOf({ ...lit, connected: true, preview: true })).toBeUndefined();
  });
});
