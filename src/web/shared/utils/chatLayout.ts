import { widestPanel } from "./panelWidth.ts";

type ChatPresentation = "docked" | "floating" | "mobile-tab";
export type ChatMode = "docked" | "floating";

export interface ChatPanelSize {
  width: number;
  height: number;
}

interface ChatToastLayout {
  /** Docks desktop toasts inside the left panel when floating would collide with Chat or the toolbar. */
  dockInLeftPanel: boolean;
  maxWidth: number;
  right: number;
  bottom: number;
}

export interface ChatLayout {
  presentation: ChatPresentation;
  canDock: boolean;
  /** Visible map width after accounting for a docked right-rail Chat. */
  mapWidth: number;
  mapHeight: number;
  narrowDesktopMap: boolean;
  shortDesktopMap: boolean;
  minW: number;
  maxW: number;
  minH: number;
  maxH: number;
  width: number;
  height: number;
  /** What floating Chat or its pill covers of the map's lower right corner, margins included. */
  covers: ChatPanelSize | null;
  toast: ChatToastLayout;
}

export interface ChatLayoutInput {
  windowWidth: number;
  windowHeight: number;
  panelWidth: number;
  chatMode: ChatMode;
  chatDockedWidth: number;
  chatPanelSize: ChatPanelSize;
  chatOpen: boolean;
  chatMinimized: boolean;
  /** Chat has no messages yet. */
  chatEmpty: boolean;
  rootFontPx: number;
  /** Where the controls and notices along the map's top edge end, measured from the top of the map. */
  topChromeBottomPx: number;
  /** Fixed pixel width reserved on the right of a docked Chat header for frameless window controls. */
  desktopControlsPx?: number;
}

const DESKTOP_MIN = 768;
export const CHAT_DOCK_MIN_VIEWPORT = 1200;
export const MAP_MIN_DOCKED = 360;
const NARROW_MAP_THRESHOLD = 620;
const SHORT_DESKTOP_HEIGHT = 480;
/** Between floating Chat or a toast and the controls above it. */
const TOP_GAP = 12;
/** Fits the pill with its longest label at the largest text size, on touch too. */
const PILL_COVER: ChatPanelSize = { width: 224, height: 72 };
/** Fits the short greeting, its three starters and the two-row composer, on touch too. */
const EMPTY_HEIGHT = 392;

export const CHAT_MIN_WIDTH = 320;
export const CHAT_MAX_WIDTH = 680;
export const CHAT_DOCK_DEFAULT_WIDTH = 400;
export const CHAT_DOCK_WIDE_WIDTH = 540;
export const CHAT_FLOAT_DEFAULT: ChatPanelSize = { width: 410, height: 520 };
export const CHAT_MIN_HEIGHT = 300;
export const CHAT_MAX_HEIGHT = 760;

export function clampDockedWidth(width: unknown): number {
  return typeof width === "number" && Number.isFinite(width)
    ? Math.round(Math.min(CHAT_MAX_WIDTH, Math.max(CHAT_MIN_WIDTH, width)))
    : CHAT_DOCK_DEFAULT_WIDTH;
}

/**
 * Single source of truth for desktop/mobile Chat presentation, pane widths, separator bounds and
 * desktop toast placement so rendered dimensions, ARIA values and clearances always agree.
 */
export function computeChatLayout({
  windowWidth,
  windowHeight,
  panelWidth,
  chatMode,
  chatDockedWidth,
  chatPanelSize,
  chatOpen,
  chatMinimized,
  chatEmpty,
  rootFontPx,
  topChromeBottomPx,
  desktopControlsPx = 0,
}: ChatLayoutInput): ChatLayout {
  const effectivePanelW = Math.min(panelWidth, widestPanel(windowWidth));
  const rawMapWidth = Math.max(0, windowWidth - effectivePanelW);
  const mapHeight = Math.max(0, windowHeight);
  const chatVisible = chatOpen && !chatMinimized;
  const pillCover = chatOpen && chatMinimized ? PILL_COVER : null;

  if (windowWidth < DESKTOP_MIN) {
    const mobileWidth = Math.max(0, windowWidth);
    return {
      presentation: "mobile-tab",
      canDock: false,
      mapWidth: mobileWidth,
      mapHeight,
      narrowDesktopMap: false,
      shortDesktopMap: false,
      minW: mobileWidth,
      maxW: mobileWidth,
      minH: mapHeight,
      maxH: mapHeight,
      width: mobileWidth,
      height: mapHeight,
      covers: null,
      toast: {
        dockInLeftPanel: false,
        maxWidth: Math.max(160, mobileWidth - 32),
        right: 16,
        bottom: 20,
      },
    };
  }

  const dockedMinBase =
    desktopControlsPx > 0 ? Math.max(CHAT_MIN_WIDTH, 208 + desktopControlsPx) : CHAT_MIN_WIDTH;
  const maxDockedW = Math.min(CHAT_MAX_WIDTH, rawMapWidth - MAP_MIN_DOCKED);
  const canDock = windowWidth >= CHAT_DOCK_MIN_VIEWPORT && maxDockedW >= dockedMinBase;
  const presentation: ChatPresentation = canDock && chatMode === "docked" ? "docked" : "floating";
  const shortDesktopMap = mapHeight < SHORT_DESKTOP_HEIGHT;
  const scaledMinW = rootFontPx > 18 ? Math.round(rootFontPx * 17) : CHAT_MIN_WIDTH;

  if (presentation === "docked") {
    const maxW = maxDockedW;
    const minW = Math.min(Math.max(dockedMinBase, scaledMinW), maxW);
    const width = Math.round(Math.min(maxW, Math.max(minW, chatDockedWidth)));
    const mapWidth = chatVisible ? Math.max(0, rawMapWidth - width) : rawMapWidth;
    const narrowDesktopMap = mapWidth < NARROW_MAP_THRESHOLD;
    const toast: ChatToastLayout = chatVisible
      ? {
          dockInLeftPanel: false,
          maxWidth: Math.max(160, mapWidth - 32),
          right: width + 16,
          bottom: 16,
        }
      : chatOpen && chatMinimized
        ? {
            dockInLeftPanel: false,
            maxWidth: Math.max(160, rawMapWidth - 32),
            right: 16,
            bottom: 76,
          }
        : {
            dockInLeftPanel: false,
            maxWidth: Math.max(160, rawMapWidth - 32),
            right: 16,
            bottom: 20,
          };

    return {
      presentation,
      canDock,
      mapWidth,
      mapHeight,
      narrowDesktopMap,
      shortDesktopMap,
      minW,
      maxW,
      minH: mapHeight,
      maxH: mapHeight,
      width,
      height: mapHeight,
      covers: pillCover,
      toast,
    };
  }

  const narrowDesktopMap = rawMapWidth < NARROW_MAP_THRESHOLD;
  const maxW = narrowDesktopMap
    ? Math.max(240, rawMapWidth - 24)
    : Math.min(CHAT_MAX_WIDTH, Math.max(240, rawMapWidth - 32));
  const minW = Math.min(Math.max(CHAT_MIN_WIDTH, scaledMinW), maxW);

  const bottomMargin = narrowDesktopMap || shortDesktopMap ? 12 : 16;
  const topReserve = topChromeBottomPx + TOP_GAP;
  const roomBelowControls = mapHeight - bottomMargin - topReserve;
  const maxH = shortDesktopMap
    ? Math.max(160, roomBelowControls)
    : narrowDesktopMap
      ? Math.max(200, Math.min(CHAT_MAX_HEIGHT, Math.round(mapHeight * 0.52), roomBelowControls))
      : Math.max(220, Math.min(CHAT_MAX_HEIGHT, mapHeight - 160, roomBelowControls));
  const scaledMinH = rootFontPx > 18 ? Math.round(rootFontPx * 18) : CHAT_MIN_HEIGHT;
  const minH = Math.min(Math.max(CHAT_MIN_HEIGHT, scaledMinH), maxH);

  const width = narrowDesktopMap
    ? maxW
    : Math.round(Math.min(maxW, Math.max(minW, chatPanelSize.width)));
  // Over a narrow map an empty Chat leaves the map in view, unless the owner chose its height.
  const compact =
    chatEmpty && narrowDesktopMap && chatPanelSize.height === CHAT_FLOAT_DEFAULT.height;
  const height = shortDesktopMap
    ? maxH
    : Math.round(Math.min(maxH, Math.max(minH, compact ? EMPTY_HEIGHT : chatPanelSize.height)));

  let toast: ChatToastLayout;
  if (chatVisible) {
    const leftOfChatRoom = rawMapWidth - width - 44;
    const besideChat = !narrowDesktopMap && leftOfChatRoom >= 220;
    const spaceAboveChat = roomBelowControls - height - TOP_GAP;
    const toastMinClearance = Math.round(rootFontPx * 7);

    if (besideChat || (effectivePanelW === 0 && leftOfChatRoom >= 160)) {
      toast = {
        dockInLeftPanel: false,
        maxWidth: Math.max(160, leftOfChatRoom),
        right: width + 28,
        bottom: 16,
      };
    } else if (spaceAboveChat >= toastMinClearance || effectivePanelW === 0) {
      toast = {
        dockInLeftPanel: false,
        maxWidth: Math.max(160, rawMapWidth - 32),
        right: narrowDesktopMap ? 12 : 16,
        bottom: height + bottomMargin + TOP_GAP,
      };
    } else {
      toast = {
        dockInLeftPanel: true,
        maxWidth: Math.max(160, effectivePanelW - 16),
        right: 16,
        bottom: 16,
      };
    }
  } else if (chatOpen && chatMinimized) {
    toast = {
      dockInLeftPanel: false,
      maxWidth: Math.max(160, rawMapWidth - 32),
      right: 16,
      bottom: 76,
    };
  } else {
    toast = {
      dockInLeftPanel: false,
      maxWidth: Math.max(160, rawMapWidth - 32),
      right: 16,
      bottom: 20,
    };
  }

  return {
    presentation,
    canDock,
    mapWidth: rawMapWidth,
    mapHeight,
    narrowDesktopMap,
    shortDesktopMap,
    minW,
    maxW,
    minH,
    maxH,
    width,
    height,
    covers: chatVisible
      ? { width: width + bottomMargin, height: height + bottomMargin }
      : pillCover,
    toast,
  };
}
