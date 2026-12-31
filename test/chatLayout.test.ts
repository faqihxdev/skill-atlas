import { describe, expect, it } from "vitest";
import { resolveAgentModel } from "../src/web/shared/utils/agents.ts";
import {
  CHAT_DOCK_DEFAULT_WIDTH,
  CHAT_DOCK_MIN_VIEWPORT,
  CHAT_DOCK_WIDE_WIDTH,
  CHAT_FLOAT_DEFAULT,
  CHAT_MAX_WIDTH,
  CHAT_MIN_HEIGHT,
  CHAT_MIN_WIDTH,
  clampDockedWidth,
  computeChatLayout,
  MAP_MIN_DOCKED,
  type ChatLayoutInput,
} from "../src/web/shared/utils/chatLayout.ts";

function resolve(overrides: Partial<ChatLayoutInput> = {}) {
  return computeChatLayout({
    windowWidth: 1440,
    windowHeight: 900,
    panelWidth: 420,
    chatMode: "docked",
    chatDockedWidth: CHAT_DOCK_DEFAULT_WIDTH,
    chatPanelSize: CHAT_FLOAT_DEFAULT,
    chatOpen: true,
    chatMinimized: false,
    chatEmpty: false,
    rootFontPx: 16,
    topChromeBottomPx: 52,
    ...overrides,
  });
}

describe("clampDockedWidth", () => {
  it("clamps finite numbers and falls back to the default width", () => {
    expect(clampDockedWidth(200)).toBe(CHAT_MIN_WIDTH);
    expect(clampDockedWidth(999)).toBe(CHAT_MAX_WIDTH);
    expect(clampDockedWidth(460.6)).toBe(461);
    expect(clampDockedWidth(Number.NaN)).toBe(CHAT_DOCK_DEFAULT_WIDTH);
    expect(clampDockedWidth("400")).toBe(CHAT_DOCK_DEFAULT_WIDTH);
  });
});

describe("computeChatLayout", () => {
  it("docks at 1440x900 with default Inspector (420 | 620 | 400)", () => {
    const layout = resolve();
    expect(layout.presentation).toBe("docked");
    expect(layout.canDock).toBe(true);
    expect(layout.width).toBe(400);
    expect(layout.height).toBe(900);
    expect(layout.mapWidth).toBe(620);
    expect(layout.minW).toBe(320);
    expect(layout.maxW).toBe(660);
    expect(layout.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 588,
      right: 416,
      bottom: 16,
    });
  });

  it("clamps docked width to 320px at 1440x900 with Wide Inspector (760 | 360 | 320)", () => {
    const layout = resolve({ panelWidth: 760 });
    expect(layout.presentation).toBe("docked");
    expect(layout.canDock).toBe(true);
    expect(layout.width).toBe(320);
    expect(layout.maxW).toBe(320);
    expect(layout.mapWidth).toBe(MAP_MIN_DOCKED);
    expect(760 + layout.mapWidth + layout.width).toBe(1440);
    expect(layout.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 328,
      right: 336,
      bottom: 16,
    });
  });

  it("auto-floats when dragged Inspector leaves less than 320px for docked Chat", () => {
    const layout = resolve({ panelWidth: 840 });
    expect(layout.canDock).toBe(false);
    expect(layout.presentation).toBe("floating");
    expect(layout.narrowDesktopMap).toBe(true);
    expect(layout.mapWidth).toBe(600);
    expect(layout.width).toBe(576);
  });

  it("supports manual floating at 1440x900 with beside-Chat toast clearance", () => {
    const layout = resolve({ chatMode: "floating" });
    expect(layout.canDock).toBe(true);
    expect(layout.presentation).toBe("floating");
    expect(layout.narrowDesktopMap).toBe(false);
    expect(layout.width).toBe(410);
    expect(layout.height).toBe(520);
    expect(layout.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 566,
      right: 438,
      bottom: 16,
    });
  });

  it("docks cleanly at 1280x800 and 1200x800, and auto-floats at 1199x800", () => {
    const at1280 = resolve({ windowWidth: 1280, windowHeight: 800 });
    expect(at1280.presentation).toBe("docked");
    expect(at1280.width).toBe(400);
    expect(at1280.mapWidth).toBe(460);

    const at1200 = resolve({ windowWidth: CHAT_DOCK_MIN_VIEWPORT, windowHeight: 800 });
    expect(at1200.presentation).toBe("docked");
    expect(at1200.canDock).toBe(true);
    expect(at1200.width).toBe(400);
    expect(at1200.mapWidth).toBe(380);

    const at1199 = resolve({ windowWidth: CHAT_DOCK_MIN_VIEWPORT - 1, windowHeight: 800 });
    expect(at1199.canDock).toBe(false);
    expect(at1199.presentation).toBe("floating");
    expect(at1199.width).toBe(410);
    expect(at1199.toast.dockInLeftPanel).toBe(false);
  });

  it("keeps wide short windows (1280x390) docked at full height", () => {
    const layout = resolve({ windowWidth: 1280, windowHeight: 390 });
    expect(layout.canDock).toBe(true);
    expect(layout.presentation).toBe("docked");
    expect(layout.width).toBe(400);
    expect(layout.height).toBe(390);
  });

  it("places toast above narrow floating Chat at 820x900 when headroom fits", () => {
    const layout = resolve({ windowWidth: 820, windowHeight: 900 });
    expect(layout.presentation).toBe("floating");
    expect(layout.narrowDesktopMap).toBe(true);
    expect(layout.shortDesktopMap).toBe(false);
    expect(layout.width).toBe(452);
    expect(layout.height).toBe(468);
    expect(layout.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 444,
      right: 12,
      bottom: 492,
    });
  });

  it("opens an empty Chat compact over a narrow map until its first turn", () => {
    const narrow = { windowWidth: 820, windowHeight: 900 };
    const empty = resolve({ ...narrow, chatEmpty: true });
    expect(empty.height).toBe(392);
    expect(empty.covers).toEqual({ width: 464, height: 404 });
    expect(empty.toast.bottom).toBe(416);

    const chosen = { width: CHAT_FLOAT_DEFAULT.width, height: 440 };
    expect(resolve({ ...narrow, chatEmpty: true, chatPanelSize: chosen }).height).toBe(440);
    // A short window gives Chat all its room, and a wide map has room to spare.
    expect(resolve({ windowWidth: 844, windowHeight: 390, chatEmpty: true }).height).toBe(314);
    expect(resolve({ chatMode: "floating", chatEmpty: true }).height).toBe(520);
  });

  it.each([
    ["one row", 52, 314],
    ["one coarse row", 64, 302],
    ["two rows", 100, 266],
    ["two coarse rows", 124, 242],
    ["three rows, as while reconnecting", 148, 218],
  ])(
    "starts short desktop floating Chat at 844x390 12px below the controls (%s)",
    (_rows, topChromeBottomPx, height) => {
      const layout = resolve({ windowWidth: 844, windowHeight: 390, topChromeBottomPx });
      expect(layout.presentation).toBe("floating");
      expect(layout.narrowDesktopMap).toBe(true);
      expect(layout.shortDesktopMap).toBe(true);
      expect(layout.minH).toBe(Math.min(CHAT_MIN_HEIGHT, height));
      expect(layout.maxH).toBe(height);
      expect(layout.height).toBe(height);
      // Anchored 12 px from the bottom.
      expect(layout.mapHeight - 12 - layout.height).toBe(topChromeBottomPx + 12);
      expect(layout.toast.dockInLeftPanel).toBe(true);
    },
  );

  it("keeps a usable floating Chat on very short windows", () => {
    const layout = resolve({ windowWidth: 844, windowHeight: 320, topChromeBottomPx: 148 });
    expect(layout.maxH).toBe(160);
    expect(layout.minH).toBe(160);
    expect(layout.height).toBe(160);
  });

  it("floats a toast above narrow Chat only while the controls leave room for it", () => {
    const at = (topChromeBottomPx: number) =>
      resolve({ windowWidth: 820, windowHeight: 520, topChromeBottomPx }).toast.dockInLeftPanel;
    expect(at(100)).toBe(false);
    expect(at(148)).toBe(true);
  });

  it("scales floating minW and toast clearance at 200% text (rootFontPx = 32)", () => {
    const narrowShort = resolve({ windowWidth: 820, windowHeight: 500, rootFontPx: 32 });
    expect(narrowShort.presentation).toBe("floating");
    expect(narrowShort.minW).toBe(narrowShort.maxW);
    expect(narrowShort.toast.dockInLeftPanel).toBe(true);

    const wideFloating = resolve({
      windowWidth: 1440,
      windowHeight: 900,
      chatMode: "floating",
      rootFontPx: 32,
    });
    expect(wideFloating.minW).toBe(Math.round(32 * 17));
    expect(wideFloating.width).toBe(Math.round(32 * 17));
  });

  it("switches to mobile-tab below 768px", () => {
    const layout = resolve({ windowWidth: 390, windowHeight: 844 });
    expect(layout.presentation).toBe("mobile-tab");
    expect(layout.canDock).toBe(false);
    expect(layout.mapWidth).toBe(390);
    expect(layout.width).toBe(390);
  });

  it("reserves full map width and proper toast bottom when docked Chat is minimized or closed", () => {
    const minimized = resolve({ chatMinimized: true, chatDockedWidth: CHAT_DOCK_WIDE_WIDTH });
    expect(minimized.mapWidth).toBe(1020);
    expect(minimized.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 988,
      right: 16,
      bottom: 76,
    });

    const closed = resolve({ chatOpen: false });
    expect(closed.mapWidth).toBe(1020);
    expect(closed.toast).toEqual({
      dockInLeftPanel: false,
      maxWidth: 988,
      right: 16,
      bottom: 20,
    });
  });

  it("never docks toasts into an absent left panel (panelWidth 0) when Chat is open", () => {
    const at1050 = resolve({ windowWidth: 1050, windowHeight: 700, panelWidth: 0 });
    expect(at1050.toast.dockInLeftPanel).toBe(false);
    expect(at1050.toast.right).toBeGreaterThan(at1050.width);

    const short900 = resolve({ windowWidth: 900, windowHeight: 450, panelWidth: 0 });
    expect(short900.toast.dockInLeftPanel).toBe(false);
    expect(short900.toast.right).toBeGreaterThan(short900.width);

    const wideChatShort = resolve({
      windowWidth: 900,
      windowHeight: 450,
      panelWidth: 0,
      chatPanelSize: { width: 680, height: 420 },
    });
    expect(wideChatShort.toast.dockInLeftPanel).toBe(false);
    expect(wideChatShort.toast.right).toBeGreaterThan(wideChatShort.width);
  });
});

describe("resolveAgentModel", () => {
  const claudeModels = [
    { id: "sonnet", label: "Sonnet" },
    { id: "opus", label: "Opus" },
    { id: "fable", label: "Fable" },
  ];

  it("maps the built-in Claude Sonnet default ID to the Sonnet entry", () => {
    expect(
      resolveAgentModel("claude", claudeModels, "claude-sonnet-5-6", "claude-sonnet-5-6"),
    ).toEqual({
      options: claudeModels,
      selectedId: "sonnet",
      label: "Sonnet",
    });
  });

  it("keeps a pinned Sonnet model explicit so switching to the sonnet alias still works", () => {
    expect(
      resolveAgentModel("claude", claudeModels, "claude-sonnet-4-5", "claude-sonnet-4-5"),
    ).toEqual({
      options: [{ id: "claude-sonnet-4-5", label: "claude-sonnet-4-5 (default)" }, ...claudeModels],
      selectedId: "claude-sonnet-4-5",
      label: "claude-sonnet-4-5",
    });
  });

  it("preserves an explicit selected option for an unmatched custom model ID", () => {
    expect(
      resolveAgentModel("claude", claudeModels, "claude-custom-1", "claude-sonnet-5-6"),
    ).toEqual({
      options: [{ id: "claude-custom-1", label: "claude-custom-1 (current)" }, ...claudeModels],
      selectedId: "claude-custom-1",
      label: "claude-custom-1",
    });
  });
});
