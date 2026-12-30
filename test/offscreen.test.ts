import { describe, expect, it } from "vitest";
import {
  CUE_HEIGHT,
  cueSpot,
  isShown,
  isUncovered,
  type MapRoom,
  type PaneBox,
} from "../src/web/features/graph/offscreen.ts";

/** The map beside docked Chat at 1440 px, under one row of controls. */
const MAP: MapRoom = { width: 620, height: 900, top: 52, chat: null };
/** A wider map with floating Chat over its lower right. */
const UNDER_CHAT: MapRoom = { ...MAP, width: 1020, chat: { left: 594, top: 364 } };

const card = (left: number, top: number): PaneBox => ({
  left,
  top,
  right: left + 144,
  bottom: top + 30,
});

describe("a preview of cards out of sight", () => {
  it("counts a card as in sight once enough of it shows to know it by", () => {
    expect(isShown(card(200, 200), MAP)).toBe(true);
    expect(isShown(card(607, 200), MAP)).toBe(true);
    expect(isShown(card(610, 200), MAP)).toBe(false);
    expect(isShown(card(-134, 200), MAP)).toBe(false);
    expect(isShown(card(200, 895), MAP)).toBe(false);
  });

  it("counts a card behind floating Chat as out of sight, and one it covers in part as in sight", () => {
    expect(isShown(card(860, 590), UNDER_CHAT)).toBe(false);
    expect(isShown(card(860, 100), UNDER_CHAT)).toBe(true);
    expect(isShown(card(500, 590), UNDER_CHAT)).toBe(true);
  });

  it("counts a card as covered on a map Chat fills, and by the controls above it", () => {
    const filled: MapRoom = { width: 490, height: 390, top: 100, chat: { left: 12, top: 112 } };
    expect(isUncovered(card(20, 150), filled)).toBe(false);
    expect(isUncovered(card(-60, 150), filled)).toBe(false);
    const open = { ...filled, chat: null };
    expect(isUncovered(card(20, 150), open)).toBe(true);
    expect(isUncovered(card(20, 60), open)).toBe(false);
    expect(isUncovered(card(20, 85), open)).toBe(true);
  });

  it("points from the edge a card lies past, level with the card", () => {
    expect(cueSpot([card(860, 590)], MAP)).toEqual({
      side: "right",
      left: 368,
      top: 583,
      width: 240,
    });
    expect(cueSpot([card(-400, 590)], MAP)).toMatchObject({ side: "left", left: 12, top: 583 });
    expect(cueSpot([card(200, 1300)], MAP)).toMatchObject({
      side: "bottom",
      left: 152,
      top: 900 - 12 - CUE_HEIGHT,
    });
    expect(cueSpot([card(200, -300)], MAP)).toMatchObject({ side: "top", left: 152, top: 64 });
  });

  it("stays clear of the controls and inside the map for a card past a corner", () => {
    expect(cueSpot([card(860, 10)], MAP)).toMatchObject({ side: "right", top: 64 });
    expect(cueSpot([card(900, 1100)], MAP)).toMatchObject({ side: "right", top: 900 - 12 - 44 });
  });

  it("points at the nearest of several, and nowhere once one of them shows", () => {
    expect(cueSpot([card(1400, 200), card(200, 950)], MAP)).toMatchObject({ side: "bottom" });
    expect(cueSpot([card(1400, 200), card(200, 200)], MAP)).toBeNull();
  });

  it("keeps clear of floating Chat, and points into it at a card behind it", () => {
    // Past the right edge, level with Chat: at that edge, above Chat.
    expect(cueSpot([card(1100, 700)], UNDER_CHAT)).toMatchObject({
      side: "right",
      left: 1020 - 12 - 240,
      top: 364 - 12 - CUE_HEIGHT,
    });
    // Past the bottom under Chat: at that edge, beside Chat.
    expect(cueSpot([card(700, 1100)], UNDER_CHAT)).toMatchObject({
      side: "bottom",
      left: 594 - 12 - 240,
      top: 900 - 12 - CUE_HEIGHT,
    });
    expect(cueSpot([card(640, 700)], UNDER_CHAT)).toMatchObject({
      side: "right",
      left: 594 - 12 - 240,
      top: 693,
    });
    expect(cueSpot([card(860, 390)], UNDER_CHAT)).toMatchObject({
      side: "bottom",
      top: 364 - 12 - CUE_HEIGHT,
    });
  });

  it("shows no cue where none fits, as on a map Chat fills", () => {
    expect(cueSpot([card(860, 40)], { width: 390, height: 118, top: 64, chat: null })).toBeNull();
    const filled = { width: 490, height: 390, top: 52, chat: { left: 12, top: 64 } };
    expect(cueSpot([card(860, 200)], filled)).toBeNull();
  });
});
