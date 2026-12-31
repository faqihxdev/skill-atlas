import {
  Background,
  BackgroundVariant,
  ReactFlow,
  ReactFlowProvider,
  ViewportPortal,
  useReactFlow,
  useViewportStore,
  type Edge,
  type Node,
  type NodeHandle,
  type ReactFlowInstance,
} from "@xyflow/react";
import { useCallback, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { AtlasNode } from "../../../shared/atlas.ts";
import { useAnimatedBoxes, type Box } from "../../shared/hooks/useAnimatedBoxes.ts";
import { useElementResize } from "../../shared/hooks/useElementResize.ts";
import { useOnChange } from "../../shared/hooks/useOnChange.ts";
import { useTimers } from "../../shared/hooks/useTimers.ts";
import { useUnfoldSelected } from "../../shared/hooks/useUnfoldSelected.ts";
import { useWindowBlur } from "../../shared/hooks/useWindowBlur.ts";
import { useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi, type MapFocus } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { useVisibleToastKey } from "../../shared/ui/Toasts.tsx";
import {
  countBySeverity,
  countProblems,
  matchesHighlight,
  type AtlasIndex,
} from "../../shared/utils/atlasIndex.ts";
import type { ChatLayout } from "../../shared/utils/chatLayout.ts";
import { CHAT_SETUP_PROMPT } from "../../shared/utils/chatPrompt.ts";
import { desktop } from "../../shared/utils/desktop.ts";
import {
  cardSelector,
  focusFirstSoon,
  focusSoon,
  groupSelector,
} from "../../shared/utils/focus.ts";
import {
  DUR_BASE,
  DUR_MID,
  DUR_SLOW,
  easeOutSoft,
  motionMs,
  prefersReducedMotion,
  STAGGER_LANE,
  STAGGER_ROW,
} from "../../shared/utils/motion.ts";
import { AtlasCard, LaneLabel, type CardNode, type LaneNode } from "./AtlasCard.tsx";
import { computeEdgeGeometry, EdgeLayer } from "./EdgeLayer.tsx";
import { mapPlan } from "./focusOrder.ts";
import { GraphControls } from "./GraphControls.tsx";
import { GroupFrame, type FrameNode } from "./GroupFrame.tsx";
import { firstSkillsFolder, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import type { SkillGroup } from "../../shared/utils/skillGroups.ts";
import {
  clearHover,
  consumeFocusClearFocus,
  finishLeave,
  flightTarget,
  manualCameraSeq,
  muteNextFocusPan,
  noteManualCameraMove,
  suppressCardHover,
  takeMutedFocusPan,
  trackFlight,
} from "./hoverGuard.ts";
import { computeLayout, FRAME_PAD, GROUP_HEAD, type Layout } from "./layout.ts";
import { FocusAnnouncer, MapFocusBar } from "./MapFocusBar.tsx";
import {
  buildVisualEdges,
  buildVisualNodes,
  CARD_SIZE,
  FIT_PADDING,
  lensView,
  linksFrom,
  READABLE_ZOOM,
  type LinkEnd,
} from "./model.ts";
import { isShown, isUncovered, type MapRoom, type PaneBox } from "./offscreen.ts";
import { OffscreenCue } from "./OffscreenCue.tsx";
import { sideRoomAt, type SideRoom } from "./sideRoom.ts";
import { clearNames, isNameCovered, topShift, type TopRoom } from "./topRoom.ts";

const NODE_TYPES = { card: AtlasCard, lane: LaneLabel, frame: GroupFrame };
/** Links are drawn by EdgeLayer, so React Flow gets none. */
const NO_EDGES: Edge[] = [];
const EMPTY_HANDLES: NodeHandle[] = [];
/**
 * A node's size in full, so React Flow has nothing to measure. It gets new node objects on every
 * render: without `handles` it would measure and draw each one again, and without `measured` it
 * would forget their sizes, which the first view waits for.
 */
const sized = (width: number, height: number) => ({
  width,
  height,
  measured: { width, height },
  handles: EMPTY_HANDLES,
});
const PRO_OPTIONS = { hideAttribution: true };
const FIT = {
  padding: FIT_PADDING,
  maxZoom: 1,
} as const;
/** Below this zoom card labels are too small to read, so the first view starts here instead. */
const EDGE_PAD = 36;
/** 16 px below the map controls, whose bottom edge sits 52 px down the map. */
const TOP_PAD = 68;
const MOVE_MS = DUR_SLOW;
const NUDGE_MS = DUR_MID;
const VISIBLE_MARGIN = 24;
/** A sub-group's name sits in a pill that reaches this far left of its place, as in LaneLabel. */
const SUBGROUP_OVERHANG = 6;

let hasEntered = false;
let focusPanRaf: number | null = null;

const DIRECTIONS: Record<string, [number, number]> = {
  ArrowRight: [1, 0],
  ArrowLeft: [-1, 0],
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
};

interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

/** A view to come back to, for as long as `manualCameraSeq()` still reads `seq`. */
interface SavedView extends TopRoom {
  view: Viewport;
  seq: number;
}

interface SafeRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  kind: "full" | "beside-chat" | "above-chat";
}

interface GraphBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  empty: boolean;
}

interface MapChromeSnapshot {
  pane: DOMRect;
  overlays: DOMRect[];
  chat: DOMRect | null;
  pill: DOMRect | null;
}

interface MapChromeCache {
  snapshot: MapChromeSnapshot | null;
  paneEl: HTMLElement | null;
}

const mapChromeCache: MapChromeCache = { snapshot: null, paneEl: null };

function invalidateMapChrome(): void {
  mapChromeCache.snapshot = null;
}

/** Returns the ResizeObserver-cached pane and overlay rects, measuring live only when stale. */
function readMapChrome(live = false): MapChromeSnapshot | null {
  if (!live && mapChromeCache.snapshot !== null) return mapChromeCache.snapshot;
  const paneEl = mapChromeCache.paneEl?.isConnected
    ? mapChromeCache.paneEl
    : document.querySelector<HTMLElement>(".react-flow");
  if (!paneEl) return null;
  mapChromeCache.paneEl = paneEl;
  const measured = measureMapChrome(paneEl);
  mapChromeCache.snapshot = measured;
  return measured;
}

/** Room kept between a placed card and the map's edges or the controls. */
const CLEAR_GAP = 8;
const MIN_ZOOM = 0.2;
/** How much smaller than its smallest a frame may draw its cards to keep the lane names clear. */
const NAMES_WORTH = 0.9;

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), Math.max(low, high));

/**
 * The map controls and any non-closing notice over the map, relative to the map's top left corner.
 * A notice slides in, so where it stands along the top is read from its wrapper, which holds still.
 */
function mapOverlays(paneEl: Element, pane: DOMRect): DOMRect[] {
  const main = paneEl.closest("main");
  if (!main) return [];
  const overlays = [
    ...main.querySelectorAll<HTMLElement>(".map-controls"),
    ...main.querySelectorAll<HTMLElement>('[data-map-notice] > :not([data-closing="true"])'),
  ];
  return overlays.flatMap((overlay) => {
    const rect = overlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [];
    const row = overlay.closest("[data-map-notice]")?.getBoundingClientRect() ?? rect;
    return [new DOMRect(rect.left - pane.left, row.top - pane.top, rect.width, row.height)];
  });
}

/** `mapOverlays`, for a caller that has not measured the map itself. */
function readOverlays(): DOMRect[] {
  const paneEl = document.querySelector<HTMLElement>(".react-flow");
  return paneEl ? mapOverlays(paneEl, paneEl.getBoundingClientRect()) : [];
}

/** Bottom edge (relative to `view.top`) of map controls and non-closing desktop overlay notices overlapping `[left, right]`. */
function topObstructionBottom(
  overlays: readonly DOMRect[],
  view: DOMRect,
  left: number,
  right: number,
): number {
  const above = overlays.filter(
    (rect) => right > view.left + rect.left - 8 && left < view.left + rect.right + 8,
  );
  return Math.max(0, ...above.map((rect) => Math.ceil(rect.bottom)));
}

function overlappingRect(element: HTMLElement | null | undefined, pane: DOMRect): DOMRect | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const overlapsPane =
    rect.right > pane.left &&
    rect.left < pane.right &&
    rect.bottom > pane.top &&
    rect.top < pane.bottom;
  return overlapsPane ? rect : null;
}

function activeChatRect(paneEl: Element, pane: DOMRect): DOMRect | null {
  return overlappingRect(
    paneEl
      .closest("main")
      ?.querySelector<HTMLElement>('[data-chat-panel]:not([data-closing="true"])'),
    pane,
  );
}

function activeChatPillRect(paneEl: Element, pane: DOMRect): DOMRect | null {
  return overlappingRect(
    paneEl
      .closest("main")
      ?.querySelector<HTMLElement>('[data-chat-pill]:not([data-closing="true"])'),
    pane,
  );
}

function measureMapChrome(paneEl: HTMLElement): MapChromeSnapshot | null {
  const pane = paneEl.getBoundingClientRect();
  if (pane.width <= 0 || pane.height <= 0) return null;
  return {
    pane,
    overlays: mapOverlays(paneEl, pane),
    chat: activeChatRect(paneEl, pane),
    pill: activeChatPillRect(paneEl, pane),
  };
}

/**
 * Keeps pane, overlay and floating Chat rects cached via `ResizeObserver`, refreshing after
 * natural layout and invalidating only on structural chrome mount/unmount, closing toggles or
 * window resize so stepping cards does not force synchronous layout.
 */
function observeMapChrome(
  container: HTMLDivElement,
  topChromeRef: RefObject<HTMLDivElement | null>,
): () => void {
  const cache = mapChromeCache;
  const main = container.closest("main");
  const findPane = () => container.querySelector<HTMLElement>(".react-flow");
  const observedResize = new Set<Element>();
  const observedChildLists = new Set<Element>();
  const observedAttr = new Set<Element>();

  const refresh = () => {
    const paneEl = findPane();
    cache.paneEl = paneEl;
    cache.snapshot = paneEl ? measureMapChrome(paneEl) : null;
  };

  const resizeObserver = new ResizeObserver(refresh);
  const attrObserver = new MutationObserver(() => {
    cache.snapshot = null;
  });

  const syncTargets = (invalidate: boolean) => {
    const paneEl = findPane();
    cache.paneEl = paneEl;
    const nextResize = new Set<Element>();
    const nextChildLists = new Set<Element>();
    const nextAttr = new Set<Element>();
    if (paneEl) nextResize.add(paneEl);
    if (main) nextChildLists.add(main);
    const topChrome = topChromeRef.current;
    if (topChrome) nextChildLists.add(topChrome);
    if (main) {
      const toolbar = main.querySelector<HTMLElement>("[data-map-toolbar]");
      if (toolbar) nextChildLists.add(toolbar);
      for (const el of main.querySelectorAll<HTMLElement>(".map-controls")) {
        nextResize.add(el);
      }
      for (const el of main.querySelectorAll<HTMLElement>("[data-map-notice]")) {
        nextResize.add(el);
        nextChildLists.add(el);
      }
      for (const el of main.querySelectorAll<HTMLElement>("[data-map-focus-bar]")) {
        nextResize.add(el);
        nextAttr.add(el);
      }
      for (const el of main.querySelectorAll<HTMLElement>("[data-chat-panel]")) {
        nextResize.add(el);
        nextAttr.add(el);
      }
      for (const el of main.querySelectorAll<HTMLElement>("[data-chat-pill]")) {
        nextResize.add(el);
        nextAttr.add(el);
      }
    }

    for (const el of observedResize) {
      if (!nextResize.has(el)) {
        resizeObserver.unobserve(el);
        observedResize.delete(el);
      }
    }
    for (const el of nextResize) {
      if (!observedResize.has(el)) {
        resizeObserver.observe(el);
        observedResize.add(el);
      }
    }

    let childChanged = nextChildLists.size !== observedChildLists.size;
    if (!childChanged) {
      for (const el of nextChildLists) {
        if (!observedChildLists.has(el)) {
          childChanged = true;
          break;
        }
      }
    }
    if (childChanged) {
      childObserver.disconnect();
      observedChildLists.clear();
      for (const el of nextChildLists) {
        observedChildLists.add(el);
        childObserver.observe(el, { childList: true });
      }
    }

    let attrChanged = nextAttr.size !== observedAttr.size;
    if (!attrChanged) {
      for (const el of nextAttr) {
        if (!observedAttr.has(el)) {
          attrChanged = true;
          break;
        }
      }
    }
    if (attrChanged) {
      attrObserver.disconnect();
      observedAttr.clear();
      for (const el of nextAttr) {
        observedAttr.add(el);
        attrObserver.observe(el, { attributes: true, attributeFilter: ["data-closing"] });
      }
    }

    if (invalidate) cache.snapshot = null;
  };

  const childObserver = new MutationObserver(() => syncTargets(true));
  const onWindowResize = () => {
    cache.snapshot = null;
  };
  window.addEventListener("resize", onWindowResize);
  syncTargets(false);

  return () => {
    window.removeEventListener("resize", onWindowResize);
    resizeObserver.disconnect();
    childObserver.disconnect();
    attrObserver.disconnect();
    cache.snapshot = null;
    cache.paneEl = null;
  };
}

/**
 * Candidate safe rectangles inside the map pane clear of top controls/notices and floating Chat.
 * When Chat overlaps the pane, returns both the beside-chat and above-chat strips so framing picks
 * whichever gives the target cluster higher zoom instead of forcing a narrow sidebar strip.
 */
function chatSafeRects(
  pane: DOMRect,
  overlays: readonly DOMRect[],
  chat: DOMRect | null,
): SafeRect[] {
  const topFor = (left: number, right: number) => {
    const cover = topObstructionBottom(overlays, pane, pane.left + left, pane.left + right);
    return cover > 0 ? Math.max(16, cover + 12) : 16;
  };
  const fullRect: SafeRect = {
    left: 16,
    top: topFor(16, pane.width - 16),
    right: pane.width - 16,
    bottom: pane.height - 16,
    kind: "full",
  };
  if (!chat) return [fullRect];

  const candidates: SafeRect[] = [];
  const besideRight = Math.floor(chat.left - pane.left) - 12;
  const besideTop = topFor(16, besideRight);
  if (
    besideRight - 16 >= 120 &&
    pane.height - 16 - besideTop >= 48 &&
    chat.width < pane.width * 0.8
  ) {
    candidates.push({
      left: 16,
      top: besideTop,
      right: besideRight,
      bottom: pane.height - 16,
      kind: "beside-chat",
    });
  }

  const aboveBottom = Math.floor(chat.top - pane.top) - 12;
  const aboveTop = topFor(16, pane.width - 16);
  if (pane.width - 32 >= 120 && aboveBottom - aboveTop >= 48) {
    candidates.push({
      left: 16,
      top: aboveTop,
      right: pane.width - 16,
      bottom: aboveBottom,
      kind: "above-chat",
    });
  }

  return candidates.length > 0 ? candidates : [fullRect];
}

/** True when a pane-relative box fits inside the map clear of top chrome and floating Chat. */
function isBoxClearOfChrome(
  pane: DOMRect,
  overlays: readonly DOMRect[],
  chat: DOMRect | null,
  pill: DOMRect | null,
  box: { left: number; top: number; right: number; bottom: number },
  checkPill = false,
): boolean {
  if (box.left < 8 || box.right > pane.width - 8 || box.bottom > pane.height - 8) return false;
  const cover = topObstructionBottom(overlays, pane, pane.left + box.left, pane.left + box.right);
  const minTop = cover > 0 ? cover + 8 : 8;
  if (box.top < minTop) return false;
  if (chat) {
    const pad = 12;
    if (
      box.left < chat.right - pane.left + pad &&
      box.right > chat.left - pane.left - pad &&
      box.top < chat.bottom - pane.top + pad &&
      box.bottom > chat.top - pane.top - pad
    ) {
      return false;
    }
  }
  if (checkPill && pill) {
    const pad = 8;
    if (
      box.left < pill.right - pane.left + pad &&
      box.right > pill.left - pane.left - pad &&
      box.top < pill.bottom - pane.top + pad &&
      box.bottom > pill.top - pane.top - pad
    ) {
      return false;
    }
  }
  return true;
}

/** Picks the safe area that holds `bounds` at the highest readable zoom (tie-breaking by pan or context). */
function pickBestSafeArea(
  rects: readonly SafeRect[],
  bounds: { width: number; height: number },
  options: {
    minZoom: number;
    maxZoom: number;
    panDistance?: (rect: SafeRect, zoom: number) => number;
  },
): { rect: SafeRect; achievableZoom: number; fitsFully: boolean } {
  let best: {
    rect: SafeRect;
    rawFit: number;
    achievableZoom: number;
    fitsFully: boolean;
    pan: number;
  } | null = null;
  for (const rect of rects) {
    const availW = Math.max(1, rect.right - rect.left);
    const availH = Math.max(1, rect.bottom - rect.top);
    const rawFit = Math.min(
      availW / Math.max(1, bounds.width),
      availH / Math.max(1, bounds.height),
    );
    const achievableZoom = Math.min(options.maxZoom, Math.max(options.minZoom, rawFit));
    const fitsFully =
      bounds.width * achievableZoom <= availW + 0.5 &&
      bounds.height * achievableZoom <= availH + 0.5;
    const pan = options.panDistance ? options.panDistance(rect, achievableZoom) : 0;
    const candidate = { rect, rawFit, achievableZoom, fitsFully, pan };
    if (!best) {
      best = candidate;
      continue;
    }
    if (candidate.fitsFully !== best.fitsFully) {
      if (candidate.fitsFully) best = candidate;
      continue;
    }
    if (Math.abs(candidate.achievableZoom - best.achievableZoom) > 0.02) {
      if (candidate.achievableZoom > best.achievableZoom) best = candidate;
      continue;
    }
    if (Math.abs(candidate.rawFit - best.rawFit) > 0.02) {
      if (candidate.rawFit > best.rawFit) best = candidate;
      continue;
    }
    if (options.panDistance) {
      if (candidate.pan < best.pan) best = candidate;
    } else if (candidate.rect.kind === "beside-chat" && best.rect.kind !== "beside-chat") {
      best = candidate;
    }
  }
  const chosen = best ?? {
    rect: rects[0] ?? { left: 16, top: 16, right: 300, bottom: 200, kind: "full" as const },
    achievableZoom: options.maxZoom,
    fitsFully: false,
  };
  return {
    rect: chosen.rect,
    achievableZoom: chosen.achievableZoom,
    fitsFully: chosen.fitsFully,
  };
}

/** Pulls the map up when centering leaves empty sky above the lanes while cards extend past the bottom. */
function clampEmptySky(
  allBounds: GraphBounds,
  pane: DOMRect,
  safeRect: SafeRect,
  view: Viewport,
  targetTopY: number,
): Viewport {
  if (allBounds.empty) return view;
  const topEdge = view.y + allBounds.y * view.zoom;
  const bottomEdge = view.y + (allBounds.y + allBounds.height) * view.zoom;
  const visibleBottom = Math.min(pane.height - 16, safeRect.bottom);
  if (topEdge <= safeRect.top || bottomEdge <= visibleBottom) return view;
  const maxBySky = topEdge - safeRect.top;
  const maxByOverflow = bottomEdge - visibleBottom;
  const maxByTarget = view.y + targetTopY * view.zoom - safeRect.top;
  const pullUp = Math.max(0, Math.min(maxBySky, maxByOverflow, maxByTarget));
  return pullUp > 0.5 ? { ...view, y: view.y - pullUp } : view;
}

/**
 * Keeps a card or group header that a viewport would put under the map controls clear of them.
 * On a short map, such as the strip above an expanded mobile sheet, it moves the box into the
 * strip below the controls or the space beside them, whichever holds it larger, and zooms out
 * only as far as that space needs.
 */
function clearOfOverlays(
  overlays: readonly DOMRect[],
  pane: DOMRect,
  box: { x: number; y: number; w: number; h: number },
  view: Viewport,
): Viewport {
  const now = {
    left: view.x + box.x * view.zoom,
    top: view.y + box.y * view.zoom,
    w: box.w * view.zoom,
    h: box.h * view.zoom,
  };
  const covered = overlays.some(
    (rect) =>
      now.left < rect.right + 4 &&
      now.left + now.w > rect.left - 4 &&
      now.top < rect.bottom + 4 &&
      now.top + now.h > rect.top - 4,
  );
  if (!covered) return view;
  const coverBottom = Math.max(...overlays.map((rect) => rect.bottom));
  const coverLeft = Math.min(...overlays.map((rect) => rect.left));
  const coverRight = Math.max(...overlays.map((rect) => rect.right));
  const spaces = [
    {
      left: CLEAR_GAP,
      top: coverBottom + CLEAR_GAP,
      right: pane.width - CLEAR_GAP,
      bottom: pane.height - CLEAR_GAP,
    },
    {
      left: coverRight + CLEAR_GAP,
      top: CLEAR_GAP,
      right: pane.width - CLEAR_GAP,
      bottom: pane.height - CLEAR_GAP,
    },
    {
      left: CLEAR_GAP,
      top: CLEAR_GAP,
      right: coverLeft - CLEAR_GAP,
      bottom: pane.height - CLEAR_GAP,
    },
  ].filter((space) => space.right > space.left && space.bottom > space.top);
  const centreX = now.left + now.w / 2;
  const centreY = now.top + now.h / 2;
  let best: { view: Viewport; moved: number } | null = null;
  for (const space of spaces) {
    const zoom = Math.max(
      MIN_ZOOM,
      Math.min(view.zoom, (space.right - space.left) / box.w, (space.bottom - space.top) / box.h),
    );
    const w = box.w * zoom;
    const h = box.h * zoom;
    const left = clamp(centreX - w / 2, space.left, space.right - w);
    const top = clamp(centreY - h / 2, space.top, space.bottom - h);
    const moved = Math.abs(left + w / 2 - centreX) + Math.abs(top + h / 2 - centreY);
    const candidate = { view: { x: left - box.x * zoom, y: top - box.y * zoom, zoom }, moved };
    if (
      !best ||
      zoom > best.view.zoom + 0.001 ||
      (Math.abs(zoom - best.view.zoom) <= 0.001 && moved < best.moved)
    ) {
      best = candidate;
    }
  }
  return best?.view ?? view;
}

/** Each card's place from the top of its column, which staggers the first view's entrance. */
function rowsOf(layout: Layout): Map<string, number> {
  const perColumn = new Map<number, string[]>();
  for (const [id, column] of layout.columns) {
    perColumn.set(column, [...(perColumn.get(column) ?? []), id]);
  }
  const rowOf = new Map<string, number>();
  for (const ids of perColumn.values()) {
    ids
      .sort((a, b) => (layout.positions.get(a)?.y ?? 0) - (layout.positions.get(b)?.y ?? 0))
      .forEach((id, row) => rowOf.set(id, row));
  }
  return rowOf;
}

/** The selector of what keyboard focus lands on for a card or a group's header. */
function endSelector(id: string): string {
  return id.startsWith("group:") ? groupSelector(id) : cardSelector(id);
}

/** The drawn box of a card, or of a group's header. */
function endElement(id: string): HTMLElement | null {
  const target = document.querySelector<HTMLElement>(endSelector(id));
  return target?.closest<HTMLElement>(".atlas-card") ?? target;
}

interface GraphViewProps {
  index: AtlasIndex;
  stale: boolean;
  chatLayout: ChatLayout;
  panelExpanded: boolean;
  /** Runs as the map appears, placed and ready to use. */
  onReady: () => void;
  /** Leads the global controls while a project workspace exists. */
  workspaceMenu: ReactNode;
}

function GraphCanvas({
  index,
  stale,
  chatLayout,
  panelExpanded,
  onReady,
  workspaceMenu,
}: GraphViewProps) {
  const flow = useReactFlow();
  const selectedId = useUi((state) => state.selectedId);
  const hoveredId = useUi((state) => state.hoveredId);
  const cardFocusId = useUi((state) => state.cardFocusId);
  const foldedGroups = useUi((state) => state.foldedGroups);
  const mapFocus = useUi((state) => state.mapFocus);
  const focusStep = useUi((state) => state.focusStep);
  const focusRestoreNonce = useUi((state) => state.focusRestoreNonce);
  const mapPreview = useUi((state) => state.mapPreview);
  const chatRevealNodes = useUi((state) => state.chatRevealNodes);
  const reveal = useUi((state) => state.reveal);
  const fitNonce = useUi((state) => state.fitNonce);
  const resizeNonce = useUi((state) => state.resizeNonce);
  const chatVisible = useUi((state) => state.chatOpen && !state.chatMinimized);
  const toastKey = useVisibleToastKey();
  const select = useUi((state) => state.select);
  const topChromeBottomPx = useUi((state) => state.topChromeBottomPx);
  const setTopChromeBottom = useUi((state) => state.setTopChromeBottom);
  const setHighlightCovered = useUi((state) => state.setHighlightCovered);
  const clearFocusStep = useUi((state) => state.clearFocusStep);
  const clearMapPreview = useUi((state) => state.clearMapPreview);

  const chatPlace = chatVisible ? chatLayout.presentation : null;
  const lens = mapFocus?.kind === "lens" ? mapFocus.provider : null;
  const problemsActive = mapFocus?.kind === "problems" && countProblems(index) > 0;
  const chatFocus = mapFocus?.kind === "chat" ? mapFocus : null;

  const [ready, setReady] = useState(false);
  const [settledStepNonce, setSettledStepNonce] = useState(0);
  const timers = useTimers();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const topChromeRef = useRef<HTMLDivElement | null>(null);
  const prevPanelExpanded = useRef(panelExpanded);
  const suppressPanelNudge = useRef(false);
  const preProblemsView = useRef<SavedView | null>(null);
  const preChatHighlightView = useRef<SavedView | null>(null);
  const lastLiveChatOriginView = useRef<(SavedView & { turnId?: string }) | null>(null);
  const chatRevealPending = useRef(false);
  const topRoom = useRef<TopRoom & { seq: number }>({ bottom: 0, nudge: 0, seq: 0 });
  const sideRoom = useRef<SideRoom>({ width: 0, slide: null });
  const prevFocusRef = useRef<MapFocus | null>(mapFocus);
  const prevRestoreNonceRef = useRef(focusRestoreNonce);
  useWindowBlur(() => clearMapPreview());
  /**
   * While a side panel eases to a new width the map holds still: `held` says it skipped a
   * resize, and `panned` that the owner moved the map meanwhile, so it stays where they put it.
   */
  const easedResize = useRef({ held: false, panned: false });
  const [enter] = useState(() => {
    const first = !hasEntered;
    hasEntered = true;
    return first && !prefersReducedMotion();
  });

  const plan = mapPlan(index);
  const { lane } = plan;
  const groups = useMemo(
    () =>
      new Map<string, SkillGroup>(lane.framed ? lane.groups.map((group) => [group.id, group]) : []),
    [lane],
  );
  const groupOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of groups.values()) for (const id of group.ids) map.set(id, group.id);
    return map;
  }, [groups]);
  useUnfoldSelected(groupOf);
  /** Skills inside a folded group, each with the group that stands in for it on the map. */
  const folded = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, group] of groupOf) if (foldedGroups.includes(group)) map.set(id, group);
    return map;
  }, [groupOf, foldedGroups]);
  const foldedIds = useMemo(() => new Set(folded.values()), [folded]);
  // The staggered entrance belongs to the first view only: cards that join later, such as the
  // skills of a group being unfolded, fade in where they are instead of waiting their turn.
  const [entryFolds] = useState(foldedGroups);
  const entering = enter && foldedGroups === entryFolds;

  const visualNodes = useMemo(() => buildVisualNodes(index, folded), [index, folded]);
  const visuals = useMemo(() => new Map(visualNodes.map((node) => [node.id, node])), [visualNodes]);
  const visualEdges = useMemo(
    () => buildVisualEdges(index, visuals, { lens, folded }),
    [index, visuals, lens, folded],
  );
  const cardCounts = useMemo(() => {
    const map = new Map<string, { errorCount: number; warningCount: number }>();
    for (const [id, findings] of index.openFindings) {
      const counts = countBySeverity(findings);
      map.set(id, { errorCount: counts.error, warningCount: counts.warning });
    }
    return map;
  }, [index]);
  const groupCounts = useMemo(() => {
    const map = new Map<string, { errorCount: number; warningCount: number }>();
    for (const group of groups.values()) {
      const counts = countBySeverity(group.ids.flatMap((id) => index.openFindings.get(id) ?? []));
      map.set(group.id, { errorCount: counts.error, warningCount: counts.warning });
    }
    return map;
  }, [index, groups]);
  const duplicateOrigins = useMemo(() => {
    const map = new Map<string, string>();
    const scope = index.atlas.scope;
    if (!scope) return map;
    const byKey = new Map<string, AtlasNode[]>();
    for (const visual of visualNodes) {
      const { node } = visual;
      const shown = node.kind === "doc" ? node.name.replace(/^notes\//, "") : node.name;
      const key = `${node.kind}:${node.kind === "doc" && node.role === "note" ? "note" : "main"}:${shown}`;
      const list = byKey.get(key);
      if (list) list.push(node);
      else byKey.set(key, [node]);
    }
    for (const list of byKey.values()) {
      if (list.length < 2) continue;
      for (const node of list) {
        map.set(node.id, node.id.includes(":@") ? scope.name : "Global");
      }
    }
    return map;
  }, [index.atlas.scope, visualNodes]);

  const layout = useMemo(
    () =>
      // Skills in folded groups are laid out too: columns are ordered as if every group were open.
      foldedIds.size === 0
        ? plan.layout
        : computeLayout(plan.nodes, plan.edges, {
            framed: lane.framed,
            groups: lane.groups.map((group) => ({
              id: group.id,
              collapsed: foldedIds.has(group.id),
              subgroups: group.subgroups,
            })),
          }),
    [plan, lane, foldedIds],
  );
  const frameW = useMemo(
    () => new Map(layout.frames.map((frame) => [frame.id, frame.w])),
    [layout],
  );
  const graphBounds = useMemo((): GraphBounds => {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let empty = true;
    const include = (x: number, y: number, w: number, h: number) => {
      empty = false;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    };
    for (const frame of layout.frames) {
      if (!groups.has(frame.id)) continue;
      include(frame.x, frame.y, frame.w, frame.h);
    }
    for (const label of layout.labels) {
      const displayLen =
        label.count === undefined ? label.text.length : `${label.text} (${label.count})`.length;
      const width =
        label.level === "subgroup"
          ? CARD_SIZE.skill.w
          : Math.ceil(displayLen * 9.4) +
            (label.kinds.length > 0 ? 12 + label.kinds.length * 13 : 6);
      const height = label.level === "subgroup" ? 22 : 26;
      include(label.x, label.y, width, height);
    }
    for (const visual of visuals.values()) {
      const place = layout.positions.get(visual.id) ?? { x: 0, y: 0 };
      include(place.x, place.y, visual.w, visual.h);
    }
    return empty
      ? { x: 0, y: 0, width: 0, height: 0, empty: true }
      : { x: minX, y: minY, width: maxX - minX, height: maxY - minY, empty: false };
  }, [layout, visuals, groups]);

  const target = useMemo(() => {
    const boxes = new Map<string, Box>();
    for (const node of visuals.values()) {
      const place = layout.positions.get(node.id) ?? { x: 0, y: 0 };
      boxes.set(node.id, { x: place.x, y: place.y, h: node.h, frame: groupOf.get(node.id) });
    }
    // Frames and labels glide with the cards when a group folds.
    for (const frame of layout.frames) {
      boxes.set(frame.id, { x: frame.x, y: frame.y, w: frame.w, h: frame.h });
    }
    for (const label of layout.labels) {
      boxes.set(label.id, { x: label.x, y: label.y, h: 0, frame: label.group });
    }
    return boxes;
  }, [visuals, layout, groupOf]);
  useAnimatedBoxes(containerRef, target, GROUP_HEAD);

  /** What links can end at: the cards, and folded groups in place of the cards inside them. */
  const ends = useMemo(() => {
    const map = new Map<string, LinkEnd>(visuals);
    for (const id of foldedIds) {
      map.set(id, {
        kind: "skill",
        hue: "skill",
        w: frameW.get(id) ?? 0,
        h: GROUP_HEAD,
      });
    }
    return map;
  }, [visuals, foldedIds, frameW]);

  // A skill inside a folded group is shown, and lit, through the group's bar.
  const selectedEnd = selectedId === null ? null : (folded.get(selectedId) ?? selectedId);
  const steppedId =
    focusStep !== null && (chatFocus !== null || problemsActive) ? focusStep.id : null;
  const steppedEnd = steppedId === null ? null : (folded.get(steppedId) ?? steppedId);
  const stepArrived =
    motionMs(DUR_BASE) === 0 || (focusStep !== null && settledStepNonce === focusStep.nonce);

  /** The box of a card, a folded group's bar or an open group at `view`, relative to the map. */
  const boxAt = (id: string, view: Viewport): PaneBox | null => {
    const box = target.get(id);
    if (!box) return null;
    const visual = visuals.get(id);
    const w = visual?.w ?? frameW.get(id) ?? box.w ?? 0;
    const h = visual?.h ?? (foldedIds.has(id) ? GROUP_HEAD : box.h);
    const left = view.x + box.x * view.zoom;
    const top = view.y + box.y * view.zoom;
    return { left, top, right: left + w * view.zoom, bottom: top + h * view.zoom };
  };
  /** The cards and groups on the map that stand for what a preview names. */
  const placesOf = (nodeIds: readonly string[]): string[] => [
    ...new Set(
      nodeIds.flatMap((id) => (visuals.has(id) || groups.has(id) ? id : (folded.get(id) ?? []))),
    ),
  ];
  const boxesOf = (nodeIds: readonly string[], view: Viewport): PaneBox[] =>
    placesOf(nodeIds).flatMap((id) => boxAt(id, view) ?? []);
  const roomAt = (width: number, height: number): MapRoom => {
    const { covers } = chatLayout;
    return {
      width,
      height,
      top: topChromeBottomPx,
      chat: covers && { left: width - covers.width, top: height - covers.height },
    };
  };

  // Direct map hover always wins over Chat/Inspector preview.
  const effectivePreview = hoveredId === null ? mapPreview : null;
  const previewed = new Set(effectivePreview ? placesOf(effectivePreview.nodeIds) : []);
  const previewAway = useViewportStore(({ transform: [x, y, zoom], width, height }) => {
    const boxes = effectivePreview ? boxesOf(effectivePreview.nodeIds, { x, y, zoom }) : [];
    const room = roomAt(width, height);
    return boxes.length > 0 && !boxes.some((box) => isShown(box, room));
  });
  /** What a preview lights up. Out of sight there is nothing to light, so the map stays as it is. */
  const previewEnds = new Set(previewAway ? [] : [...previewed].filter((id) => ends.has(id)));

  const chatFillsMap =
    chatPlace === "mobile-tab" || (chatPlace === "floating" && chatLayout.shortDesktopMap);
  const highlightCovered = useViewportStore(({ transform: [x, y, zoom], width, height }) => {
    if (chatFocus === null || !chatFillsMap) return false;
    const room = roomAt(width, height);
    const boxes = boxesOf(chatFocus.nodeIds, flightTarget() ?? { x, y, zoom });
    return boxes.length > 0 && !boxes.some((box) => isUncovered(box, room));
  });
  useOnChange(highlightCovered, setHighlightCovered);

  // A mutually exclusive focus mode wins over hover and selection dimming.
  const chatHighlightedIds = useMemo(
    () => (chatFocus ? new Set(chatFocus.nodeIds) : null),
    [chatFocus],
  );
  const filtering = problemsActive || lens !== null || chatHighlightedIds !== null;
  const filteredOut = (node: AtlasNode) => {
    if (problemsActive) return !matchesHighlight(index, node, "problems");
    if (lens !== null) return lensView(index, node, lens).dim;
    if (chatHighlightedIds !== null) return !chatHighlightedIds.has(node.id);
    return false;
  };
  /** A group is left out only when every skill in it is. */
  const groupFilteredOut = (group: SkillGroup) =>
    group.ids.every((id) => {
      const node = index.nodes.get(id);
      return node === undefined || filteredOut(node);
    });
  const isEndFilteredOut = (endId: string): boolean => {
    const visual = visuals.get(endId);
    if (visual !== undefined) return filteredOut(visual.node);
    const group = groups.get(endId);
    if (group !== undefined) return groupFilteredOut(group);
    return false;
  };

  const singlePreviewEnd = previewEnds.size === 1 ? ([...previewEnds][0] ?? null) : null;
  const singlePreviewKept =
    singlePreviewEnd !== null &&
    ends.has(singlePreviewEnd) &&
    !(filtering && isEndFilteredOut(singlePreviewEnd));
  const multiPreview = previewEnds.size > 1;
  const hoveredEnd = hoveredId !== null && ends.has(hoveredId) ? hoveredId : null;
  const focusId =
    hoveredEnd !== null
      ? hoveredEnd
      : singlePreviewKept
        ? singlePreviewEnd
        : multiPreview
          ? null
          : steppedEnd && ends.has(steppedEnd)
            ? steppedEnd
            : selectedEnd;

  const steppingFocus =
    hoveredEnd === null &&
    !singlePreviewKept &&
    !multiPreview &&
    steppedEnd !== null &&
    focusId === steppedEnd;
  const stepHeld = steppingFocus && !stepArrived;

  const neighbours = useMemo(() => {
    if (!focusId) return null;
    const set = new Set([focusId]);
    for (const edge of visualEdges) {
      if (edge.source === focusId) set.add(edge.target);
      if (edge.target === focusId) set.add(edge.source);
    }
    return set;
  }, [focusId, visualEdges]);

  const rows = useMemo(() => rowsOf(layout), [layout]);
  const [enterDuration] = useState(() => {
    if (!enter) return 0;
    let maxDelay = layout.frames.length > 0 ? STAGGER_LANE : 0;
    for (const visual of visualNodes) {
      const delay =
        (layout.columns.get(visual.id) ?? 0) * STAGGER_LANE +
        (rows.get(visual.id) ?? 0) * STAGGER_ROW;
      if (delay > maxDelay) maxDelay = delay;
    }
    return maxDelay + DUR_SLOW + 50;
  });
  const enterClearedRef = useRef(false);
  const bindFlowEnter = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || !enter || enterClearedRef.current) return undefined;
      element.classList.add("atlas-enter");
      const timer = window.setTimeout(() => {
        enterClearedRef.current = true;
        element.classList.remove("atlas-enter");
      }, enterDuration);
      return () => {
        window.clearTimeout(timer);
      };
    },
    [enter, enterDuration],
  );

  // One Tab stop for the whole map; arrow keys move between cards and group headers.
  const focusable = (id: string | null): id is string =>
    id !== null && (visuals.has(id) || frameW.has(id));
  const firstCard = visualNodes[0]?.id ?? null;
  const firstFrame = layout.frames[0]?.id ?? null;
  const tabStop = [cardFocusId, selectedEnd, firstCard, firstFrame].find(focusable) ?? null;

  const focusFiltered = focusId !== null && filtering && isEndFilteredOut(focusId);
  const connected = new Set<string>();
  if (focusId !== null && !focusFiltered && !stepHeld) {
    for (const edge of visualEdges) {
      if (edge.source === edge.target) continue;
      const other =
        edge.source === focusId ? edge.target : edge.target === focusId ? edge.source : null;
      if (other !== null) connected.add(other);
    }
  }
  const dimmed = new Set<string>();
  const cards: CardNode[] = [];
  for (const visual of visualNodes) {
    const box = target.get(visual.id);
    if (!box) continue;
    const lensed = lens ? lensView(index, visual.node, lens) : { note: null, dim: false };
    const filtered = filteredOut(visual.node);
    const outsideFocus = neighbours !== null && !neighbours.has(visual.id);
    const isFocus = visual.id === focusId;
    // A filter is the truth about every card; without a filter, multi-node preview runs a dry-run.
    const dim = filtering
      ? filtered
      : multiPreview
        ? !previewEnds.has(visual.id) && visual.id !== selectedEnd
        : !isFocus && outsideFocus;
    if (filtered) dimmed.add(visual.id);
    const counts = cardCounts.get(visual.id);
    const isStepped = visual.id === steppedId;
    cards.push({
      id: visual.id,
      type: "card",
      position: { x: box.x, y: box.y },
      ...sized(visual.w, visual.h),
      zIndex: 1,
      data: {
        visual,
        selected: visual.id === selectedId,
        stepped: isStepped,
        stepNonce: isStepped ? (focusStep?.nonce ?? 0) : 0,
        arrivalReady: isStepped && stepArrived,
        preview: previewed.has(visual.id),
        inFocusSet: (chatFocus !== null || problemsActive) && !filtered,
        connected: connected.has(visual.id),
        dim,
        errorCount: counts?.errorCount ?? 0,
        warningCount: counts?.warningCount ?? 0,
        origin: duplicateOrigins.get(visual.id) ?? null,
        lensNote: lensed.note,
        column: layout.columns.get(visual.id) ?? 0,
        row: rows.get(visual.id) ?? 0,
        enter: entering,
        tabbable: visual.id === tabStop,
        onArrow: moveFocus,
        onFocusElement: (element: HTMLElement) => ensureElementVisible(element),
      },
    });
  }
  const frames: FrameNode[] = [];
  const dimmedFrames = new Set<string>();
  for (const frame of layout.frames) {
    const group = groups.get(frame.id);
    if (!group) continue;
    const isFolded = foldedIds.has(frame.id);
    const filtered = groupFilteredOut(group);
    if (isFolded && filtered) dimmed.add(frame.id);
    const outsideFocus = neighbours !== null && !neighbours.has(frame.id);
    // An open frame is background, like a lane label: only a filter dims it.
    const dim = filtering
      ? filtered
      : isFolded
        ? multiPreview
          ? !previewEnds.has(frame.id) && frame.id !== selectedEnd
          : frame.id !== focusId && outsideFocus
        : false;
    if (dim) dimmedFrames.add(frame.id);
    const counts = groupCounts.get(frame.id);
    frames.push({
      id: frame.id,
      type: "frame",
      position: { x: frame.x, y: frame.y },
      ...sized(frame.w, frame.h),
      // Open frames sit behind cards; a folded frame acts as a card that active links reach.
      zIndex: isFolded ? 1 : -2,
      selectable: false,
      focusable: false,
      data: {
        group,
        folded: isFolded,
        w: frame.w,
        h: frame.h,
        dim,
        connected: isFolded && connected.has(frame.id),
        selected: isFolded && frame.id === selectedEnd,
        preview: previewed.has(frame.id),
        errorCount: counts?.errorCount ?? 0,
        warningCount: counts?.warningCount ?? 0,
        enter,
        tabbable: frame.id === tabStop,
        onArrow: moveFocus,
        onFocusElement: (element: HTMLElement) => ensureElementVisible(element),
      },
    });
  }
  /** Names that lit links fade across, as they do across cards. */
  const fadeBoxes: { id: string; x: number; y: number; w: number; h: number }[] = [];
  const labels = layout.labels.map((label): LaneNode => {
    const displayLen =
      label.count === undefined ? label.text.length : `${label.text} (${label.count})`.length;
    // Give sub-group headers the full skill column width so short names with wide capitals
    // (e.g. "Web") never clip to "W…", while sizing link fade masks to the label's actual text.
    const width =
      label.level === "subgroup"
        ? CARD_SIZE.skill.w
        : Math.ceil(displayLen * 9.4) + (label.kinds.length > 0 ? 12 + label.kinds.length * 13 : 6);
    const fadeWidth =
      label.level === "subgroup"
        ? Math.min(CARD_SIZE.skill.w, Math.ceil(label.text.length * 9.5) + 12)
        : width;
    const height = label.level === "subgroup" ? 22 : 26;
    if (label.level === "subgroup") {
      fadeBoxes.push({
        id: label.id,
        x: label.x - SUBGROUP_OVERHANG,
        y: label.y,
        w: fadeWidth + 2 * SUBGROUP_OVERHANG,
        h: height,
      });
    }
    return {
      id: label.id,
      type: "lane",
      position: { x: label.x, y: label.y },
      ...sized(width, height),
      // Like the cards, a sub-group's name stays above the folded bar that is closing over it.
      ...(label.level === "subgroup" ? { zIndex: 1 } : {}),
      selectable: false,
      focusable: false,
      data: {
        text: label.text,
        ...(label.count === undefined ? {} : { count: label.count }),
        kinds: label.kinds,
        level: label.level,
        dim: label.group !== undefined && dimmedFrames.has(label.group),
      },
    };
  });
  const nodes: Node[] = [...frames, ...labels, ...cards];
  const openGroups = frames.filter((frame) => !frame.data.folded).map((frame) => frame.id);
  const focusKept = focusId !== null && !stepHeld && !(filtering && dimmed.has(focusId));
  // Every line draws from the hovered, previewed, stepped or selected card and takes the colour of
  // the connected card at the other end.
  const activeEdges = focusKept ? linksFrom(focusId, visualEdges, groupOf) : [];
  const headers = new Map<string, LinkEnd>(
    openGroups.map((id) => [
      id,
      { kind: "skill", hue: "skill", w: frameW.get(id) ?? 0, h: GROUP_HEAD },
    ]),
  );
  const edgeGeometry = computeEdgeGeometry(activeEdges, ends, target, headers);

  function centreOf(id: string): { x: number; y: number } | null {
    const box = target.get(id);
    const visual = visuals.get(id);
    if (!box || !visual) return null;
    return { x: box.x + visual.w / 2, y: box.y + visual.h / 2 };
  }

  /** Takes the links from a card the pointer only rests on, until the pointer moves. */
  const dropHover = () => {
    suppressCardHover();
    clearHover();
  };

  const moveViewport = (instance: ReactFlowInstance, view: Viewport, duration: number) => {
    dropHover();
    trackFlight(
      view,
      instance.setViewport(view, {
        duration: motionMs(duration),
        ease: easeOutSoft,
        interpolate: "linear",
      }),
    );
  };

  /** Where the map comes to rest: the end of a scripted move under way, or where it stands. */
  const restingView = (): Viewport => flightTarget() ?? flow.getViewport();

  /** An element's box once the map is at rest, so two moves close together add up. */
  const restingRect = (element: HTMLElement, pane: DOMRect): DOMRect => {
    const rect = element.getBoundingClientRect();
    const now = flow.getViewport();
    const rest = restingView();
    const scale = rest.zoom / now.zoom;
    return new DOMRect(
      pane.left + rest.x + (rect.left - pane.left - now.x) * scale,
      pane.top + rest.y + (rect.top - pane.top - now.y) * scale,
      rect.width * scale,
      rect.height * scale,
    );
  };

  /** Where the controls and notices along the top end now. Floating Chat keeps clear of it too. */
  const measureTopChrome = (overlays = readOverlays()): number => {
    const bottom = Math.round(Math.max(0, ...overlays.map((rect) => rect.bottom)));
    setTopChromeBottom(bottom);
    return bottom;
  };

  /** Takes the controls as they are for granted, for a view that was set with them in place. */
  const noteTopChrome = () => {
    topRoom.current = { bottom: measureTopChrome(), nudge: 0, seq: manualCameraSeq() };
  };

  const laneNames = layout.labels.flatMap((label) => (label.level === "lane" ? [label.y] : []));

  /** Moves the map to `view`, allowing for what the controls along the top did since it was set. */
  const settleAt = (view: Viewport, room: TopRoom, duration: number): Viewport => {
    const bottom = measureTopChrome();
    const names = view.y + Math.min(...laneNames) * view.zoom;
    const shift = topShift(names, room, bottom, containerRef.current?.clientHeight ?? 0);
    const next = shift === 0 ? view : { ...view, y: view.y + shift };
    const rest = restingView();
    topRoom.current = { bottom, nudge: room.nudge + shift, seq: manualCameraSeq() };
    if (next.x !== rest.x || next.y !== rest.y || next.zoom !== rest.zoom) {
      moveViewport(flow, next, duration);
    }
    return next;
  };

  /** The room left along the top. After a manual move none of it counts as the map's own. */
  const topRoomNow = (): TopRoom => {
    const { bottom, nudge, seq } = topRoom.current;
    return { bottom, nudge: seq === manualCameraSeq() ? nudge : 0 };
  };

  /**
   * Keeps the lane names clear when the controls along the top wrap or a notice joins them, and
   * takes the room back when they shrink. Returns the new view, or null when the map stays.
   */
  const nudgeForTopChrome = (): Viewport | null => {
    const rest = restingView();
    const next = settleAt(rest, topRoomNow(), NUDGE_MS);
    return next === rest ? null : next;
  };

  /** The resting view slid sideways to use the width the map has now, or null when it stays. */
  const slideForWidth = (): Viewport | null => {
    const rest = restingView();
    const { x, room } = sideRoomAt(
      rest,
      graphBounds,
      sideRoom.current,
      containerRef.current?.clientWidth ?? 0,
      EDGE_PAD,
    );
    sideRoom.current = room;
    return x === rest.x ? null : { ...rest, x };
  };

  const saveView = (): SavedView => ({
    view: restingView(),
    ...topRoomNow(),
    seq: manualCameraSeq(),
  });

  /** `view`, moved just enough to bring the selected card out from behind docked Chat. */
  const clearOfRail = (view: Viewport): Viewport => {
    const pane = containerRef.current;
    const card = selectedEnd === null ? null : boxAt(selectedEnd, view);
    if (!pane || !card || chatPlace !== "docked") return view;
    const edge = pane.clientWidth;
    const behindRail =
      card.right > edge - CLEAR_GAP &&
      card.left < edge + chatLayout.width &&
      card.bottom > 0 &&
      card.top < pane.clientHeight;
    if (!behindRail) return view;
    const dx = Math.min(
      card.right + VISIBLE_MARGIN - edge,
      Math.max(0, card.left - VISIBLE_MARGIN),
    );
    return { ...view, x: view.x - dx };
  };

  /** Goes back to a saved view, unless the owner has moved the map since. */
  const restoreView = (saved: SavedView | null): Viewport | null =>
    saved !== null && saved.seq === manualCameraSeq()
      ? settleAt(clearOfRail(saved.view), saved, MOVE_MS)
      : null;

  /** Brings a card into view clear of chrome & Chat; returns whether the camera actually moved. */
  const centreOn = (id: string, duration = MOVE_MS): boolean => {
    const box = target.get(id);
    const visual = visuals.get(id);
    const w = visual?.w ?? frameW.get(id) ?? box?.w ?? 0;
    const h = visual?.h ?? (foldedIds.has(id) ? GROUP_HEAD : (box?.h ?? 0));
    if (!box || w <= 0 || h <= 0) return false;
    const chrome = readMapChrome();
    if (!chrome) {
      const centre = centreOf(id);
      const fallbackZoom = Math.max(flow.getZoom(), 0.85);
      if (centre) {
        suppressCardHover();
        void flow.setCenter(centre.x, centre.y, {
          zoom: fallbackZoom,
          duration: motionMs(duration),
          ease: easeOutSoft,
          interpolate: "linear",
        });
        return true;
      }
      return false;
    }

    const { pane, overlays, chat, pill } = chrome;
    // If the card is already completely in view and clear of overlays/chat, keep the camera still.
    const vp = restingView();
    const current = boxAt(id, vp);
    if (current && isBoxClearOfChrome(pane, overlays, chat, pill, current, true)) return false;

    const currentZoom = vp.zoom;
    const rects = chatSafeRects(pane, overlays, chat);

    const minimalPanFor = (
      rect: SafeRect,
      zoom: number,
    ): { x: number; y: number; dist: number } => {
      const cardW = w * zoom;
      const cardH = h * zoom;
      const curLeft = vp.x + box.x * zoom;
      const curRight = curLeft + cardW;
      let dx = 0;
      if (curLeft < rect.left) dx = rect.left - curLeft;
      else if (curRight > rect.right) dx = rect.right - curRight;
      const nextLeft = pane.left + curLeft + dx;
      const coverAtX = topObstructionBottom(overlays, pane, nextLeft, nextLeft + cardW);
      const safeTop = Math.min(rect.top, coverAtX > 0 ? Math.max(16, coverAtX + 12) : 16);
      const curTop = vp.y + box.y * zoom;
      const curBottom = curTop + cardH;
      let dy = 0;
      if (curTop < safeTop) dy = safeTop - curTop;
      else if (curBottom > rect.bottom) dy = rect.bottom - curBottom;
      return { x: vp.x + dx, y: vp.y + dy, dist: Math.abs(dx) + Math.abs(dy) };
    };

    const best = pickBestSafeArea(
      rects,
      { width: w, height: h },
      {
        minZoom: 0.5,
        maxZoom: currentZoom,
        panDistance: (rect, zoom) => minimalPanFor(rect, zoom).dist,
      },
    );
    const safeRect = best.rect;
    const zoom = best.achievableZoom;
    const cardW = w * zoom;
    const cardH = h * zoom;

    let x: number;
    let y: number;
    if (zoom === currentZoom) {
      const panned = minimalPanFor(safeRect, zoom);
      x = panned.x;
      y = panned.y;
    } else {
      const freeCenterX = (safeRect.left + safeRect.right) / 2;
      const centeredLeft = pane.left + freeCenterX - cardW / 2;
      const cover = topObstructionBottom(overlays, pane, centeredLeft, centeredLeft + cardW);
      const safeTop = cover > 0 ? cover + 8 : 12;
      const availH = Math.max(0, safeRect.bottom - safeTop);
      const desiredTop =
        cardH <= availH
          ? safeTop + (availH - cardH) / 2
          : Math.max(8, Math.min(safeTop, safeRect.bottom - cardH));
      x = freeCenterX - (box.x + w / 2) * zoom;
      y = desiredTop - box.y * zoom;
    }

    const skyClamped = clampEmptySky(graphBounds, pane, safeRect, { x, y, zoom }, box.y);
    const clear = clearOfOverlays(overlays, pane, { x: box.x, y: box.y, w, h }, skyClamped);
    const room = { top: measureTopChrome(overlays), bottom: safeRect.bottom };
    const names = laneNames.filter((name) => !isNameCovered(name, vp, room.top));
    const card = { x: box.x, y: box.y, width: w, height: h };
    const next = clearNames(clear, names, card, room, clear.zoom);
    if (
      Math.abs(next.x - vp.x) < 1 &&
      Math.abs(next.y - vp.y) < 1 &&
      Math.abs(next.zoom - vp.zoom) < 0.001
    ) {
      return false;
    }
    moveViewport(flow, next, duration);
    return true;
  };

  /** Fits all or selected nodes inside the highest-zoom safe area clear of toolbar & Chat. */
  const fitNodesToSafeArea = (
    instance: ReactFlowInstance,
    targetNodes?: { id: string }[],
    options?: { minZoom?: number; maxZoom?: number; duration?: number; anchorFirst?: boolean },
  ) => {
    const chrome = readMapChrome(true);
    const list = targetNodes
      ? instance.getNodes().filter((node) => targetNodes.some((item) => item.id === node.id))
      : instance.getNodes();
    if (!chrome || list.length === 0) {
      void instance.fitView({
        ...FIT,
        ...(targetNodes ? { nodes: targetNodes } : {}),
        ...(options ?? {}),
        ease: easeOutSoft,
        interpolate: "linear",
      });
      return;
    }
    const { pane, overlays, chat } = chrome;
    const bounds = targetNodes || graphBounds.empty ? instance.getNodesBounds(list) : graphBounds;
    if (bounds.width <= 0 || bounds.height <= 0) return;
    const vp = restingView();

    const minZoom = options?.minZoom ?? 0.2;
    const maxZoom = options?.maxZoom ?? 1;
    const rects = chatSafeRects(pane, overlays, chat);
    const best = pickBestSafeArea(rects, bounds, { minZoom, maxZoom });
    const safeRect = best.rect;
    const availW = Math.max(80, safeRect.right - safeRect.left);
    const availH = Math.max(48, safeRect.bottom - safeRect.top);
    const zoom = best.achievableZoom;

    let x: number;
    let y: number;
    let nextZoom = zoom;
    let framed = bounds;
    // When a spread-out highlight cannot fit even at minZoom, anchor its top-most card cleanly
    // at the top of the safe area so at least one highlighted card is fully visible and readable.
    if (options?.anchorFirst && !best.fitsFully) {
      const sorted = [...list].sort(
        (a, b) => a.position.y - b.position.y || a.position.x - b.position.x,
      );
      const first = sorted[0];
      const firstBounds = first ? instance.getNodesBounds([first]) : bounds;
      const fitFirst = Math.min(
        availW / Math.max(1, firstBounds.width),
        availH / Math.max(1, firstBounds.height),
      );
      nextZoom = Math.min(maxZoom, Math.min(fitFirst, Math.max(READABLE_ZOOM, vp.zoom)));
      x =
        safeRect.left +
        Math.max(0, (availW - firstBounds.width * nextZoom) / 2) -
        firstBounds.x * nextZoom;
      y = safeRect.top + 4 - firstBounds.y * nextZoom;
      framed = firstBounds;
    } else if (
      options?.anchorFirst &&
      bounds.width * vp.zoom <= availW &&
      bounds.height * vp.zoom <= availH
    ) {
      // Minimal pan at current zoom when the whole highlighted set already fits without zooming.
      nextZoom = vp.zoom;
      const curLeft = vp.x + bounds.x * nextZoom;
      const curRight = curLeft + bounds.width * nextZoom;
      const curTop = vp.y + bounds.y * nextZoom;
      const curBottom = curTop + bounds.height * nextZoom;
      let dx = 0;
      if (curLeft < safeRect.left) dx = safeRect.left - curLeft;
      else if (curRight > safeRect.right) dx = safeRect.right - curRight;
      let dy = 0;
      if (curTop < safeRect.top) dy = safeRect.top - curTop;
      else if (curBottom > safeRect.bottom) dy = safeRect.bottom - curBottom;
      x = vp.x + dx;
      y = vp.y + dy;
    } else {
      x = safeRect.left + (availW - bounds.width * zoom) / 2 - bounds.x * zoom;
      y = safeRect.top + (availH - bounds.height * zoom) / 2 - bounds.y * zoom;
    }

    const clamped = clampEmptySky(graphBounds, pane, safeRect, { x, y, zoom: nextZoom }, framed.y);
    const bottom = measureTopChrome(overlays);
    const room = { top: bottom, bottom: safeRect.bottom };
    const smallest = Math.max(MIN_ZOOM, minZoom * NAMES_WORTH);
    const view = clearNames(clamped, laneNames, framed, room, smallest);
    const nudge = view.zoom === clamped.zoom ? view.y - clamped.y : 0;
    topRoom.current = { bottom, nudge, seq: manualCameraSeq() };
    moveViewport(instance, view, options?.duration ?? 0);
  };

  /** Frames the cards of a highlight or a preview, keeping their labels readable. */
  const frameCards = (ids: readonly string[]) => {
    const { zoom } = restingView();
    fitNodesToSafeArea(
      flow,
      ids.map((id) => ({ id })),
      {
        minZoom: Math.min(0.5, zoom),
        maxZoom: Math.max(READABLE_ZOOM, zoom),
        duration: MOVE_MS,
        anchorFirst: true,
      },
    );
  };

  /** Brings what the cue at the map's edge points at into view, as a move of the owner's own. */
  const revealPreviewed = (nodeIds: readonly string[]) => {
    noteManualCameraMove();
    lastLiveChatOriginView.current = null;
    const places = placesOf(nodeIds);
    const [first] = places;
    if (places.length === 1 && first !== undefined && ends.has(first)) centreOn(first);
    else frameCards(places);
  };

  /** Pans, without zooming, just enough to show a card or group header inside the map. */
  const applyElementVisible = (element: HTMLElement | null, duration = NUDGE_MS) => {
    const pane = element?.closest(".react-flow");
    if (!element || !pane || !element.isConnected) return;
    const view = pane.getBoundingClientRect();
    const rect = restingRect(element, view);
    if (view.width <= 0 || view.height <= 0 || rect.width <= 0 || rect.height <= 0) return;
    const sidePad = Math.min(
      VISIBLE_MARGIN,
      Math.max(8, Math.floor((view.width - rect.width) / 4)),
    );
    let dx = 0;
    if (rect.width > view.width - sidePad * 2 || rect.left < view.left + sidePad) {
      dx = view.left + sidePad - rect.left;
    } else if (rect.right > view.right - sidePad) {
      dx = view.right - sidePad - rect.right;
    }
    const overlays = mapOverlays(pane, view);
    const topCover = topObstructionBottom(overlays, view, rect.left + dx, rect.right + dx);
    const overlapsTopBar = topCover > 0;

    const cardId = element.getAttribute("data-card-main");
    if (
      cardId &&
      restingView().zoom > 0.51 &&
      (rect.width > view.width - 16 ||
        (overlapsTopBar &&
          view.height > topCover + 36 &&
          rect.height > view.height - topCover - 16))
    ) {
      centreOn(cardId, duration);
      return;
    }

    let topPad: number;
    let bottomPad: number;
    if (overlapsTopBar && rect.height <= view.height - topCover - 16) {
      topPad = topCover + 8;
      bottomPad = Math.min(
        VISIBLE_MARGIN,
        Math.max(8, Math.floor((view.height - topPad - rect.height) / 2)),
      );
    } else if (view.height > 200) {
      topPad = Math.max(TOP_PAD, topCover > 0 ? topCover + 8 : 0);
      bottomPad = VISIBLE_MARGIN;
    } else {
      topPad = Math.max(8, Math.min(VISIBLE_MARGIN, Math.floor((view.height - rect.height) / 2)));
      bottomPad = Math.max(6, Math.floor((view.height - rect.height) / 2));
    }

    // Reserve any desktop floating toast overlapping the map so focus never lands under it.
    const toastViewport = document.querySelector<HTMLElement>("[data-toast-viewport]");
    const toast = toastViewport?.querySelector(".toast")
      ? toastViewport.getBoundingClientRect()
      : undefined;
    const bottomCover =
      toast &&
      toast.height > 0 &&
      toast.top < view.bottom &&
      toast.bottom > view.top &&
      rect.right + dx > toast.left - 8 &&
      rect.left + dx < toast.right + 8
        ? Math.ceil(view.bottom - toast.top)
        : 0;
    if (bottomCover > 0 && rect.height <= view.height - topPad - bottomCover - 12) {
      bottomPad = Math.max(bottomPad, bottomCover + 10);
    }

    let dy = 0;
    if (rect.height > view.height - topPad - bottomPad || rect.top < view.top + topPad) {
      dy = view.top + topPad - rect.top;
    } else if (rect.bottom > view.bottom - bottomPad) {
      dy = view.bottom - bottomPad - rect.bottom;
    }

    // Keep keyboard-focused cards clear of floating Chat panel or minimized Chat pill.
    const chatRect = activeChatRect(pane, view);
    const pillRect = chatRect ? null : activeChatPillRect(pane, view);
    const chatBlocker = chatRect ?? pillRect;
    if (chatBlocker) {
      const margin = chatRect ? 12 : 8;
      const candLeft = rect.left + dx;
      const candRight = rect.right + dx;
      const candTop = rect.top + dy;
      const candBottom = rect.bottom + dy;
      const overlapsChat =
        candLeft < chatBlocker.right + margin &&
        candRight > chatBlocker.left - margin &&
        candTop < chatBlocker.bottom + margin &&
        candBottom > chatBlocker.top - margin;
      if (overlapsChat) {
        const extraDx = chatBlocker.left - margin - candRight;
        const leftTopCover = topObstructionBottom(
          overlays,
          view,
          candLeft + extraDx,
          candRight + extraDx,
        );
        const leftMinTop = view.top + (leftTopCover > 0 ? leftTopCover + 8 : topPad);
        const canPanLeft = candLeft + extraDx >= view.left + sidePad && candTop >= leftMinTop;
        const topAtX = topObstructionBottom(overlays, view, candLeft, candRight);
        const minTop = view.top + (topAtX > 0 ? topAtX + 8 : topPad);
        const extraDy = chatBlocker.top - margin - candBottom;
        const canPanUp = candTop + extraDy >= minTop;
        if (canPanLeft && canPanUp) {
          if (Math.abs(extraDx) <= Math.abs(extraDy)) dx += extraDx;
          else dy += extraDy;
        } else if (canPanLeft) {
          dx += extraDx;
        } else if (canPanUp) {
          dy += extraDy;
        } else if (cardId) {
          centreOn(cardId, duration);
          return;
        }
      }
    }

    const vp = restingView();
    const flowBox = {
      x: (rect.left - view.left - vp.x) / vp.zoom,
      y: (rect.top - view.top - vp.y) / vp.zoom,
      w: rect.width / vp.zoom,
      h: rect.height / vp.zoom,
    };
    const next = clearOfOverlays(overlays, view, flowBox, {
      x: vp.x + dx,
      y: vp.y + dy,
      zoom: vp.zoom,
    });
    if (Math.abs(next.x - vp.x) < 1 && Math.abs(next.y - vp.y) < 1 && next.zoom === vp.zoom) return;
    moveViewport(flow, next, duration);
  };

  /** Runs one viewport adjustment per frame after React and React Flow commit layout. */
  const ensureElementVisible = (element: HTMLElement | null, duration = NUDGE_MS) => {
    if (takeMutedFocusPan()) return;
    if (focusPanRaf !== null) cancelAnimationFrame(focusPanRaf);
    focusPanRaf = requestAnimationFrame(() => {
      focusPanRaf = null;
      applyElementVisible(element, duration);
    });
  };

  /** Pans, without zooming, just enough to show a card or group header in view. */
  const ensureVisible = (id: string, duration = NUDGE_MS) => {
    ensureElementVisible(endElement(id), duration);
  };

  const restoreFocusToOnscreenCard = (
    preferred: readonly string[],
    finalView: Viewport,
    restoringCamera: boolean,
  ) => {
    const chrome = readMapChrome(true);
    const pickOnscreen = (): string | null => {
      if (!chrome) return null;
      const { pane, overlays, chat, pill } = chrome;
      const isFullyOnscreen = (r: { left: number; top: number; right: number; bottom: number }) =>
        isBoxClearOfChrome(pane, overlays, chat, pill, r, false);
      const isMostlyOnscreen = (r: {
        left: number;
        top: number;
        right: number;
        bottom: number;
      }) => {
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        return cx >= 0 && cx <= pane.width && cy >= 0 && cy <= pane.height;
      };
      const preferredEnds = [...new Set(preferred.map((id) => folded.get(id) ?? id))];
      for (const id of preferredEnds) {
        const r = boxAt(id, finalView);
        if (r && isFullyOnscreen(r)) return id;
      }
      const candidates = [
        ...visuals.keys(),
        ...[...frameW.keys()].filter((id) => foldedIds.has(id)),
      ];
      const centerX = pane.width / 2;
      const centerY = pane.height / 2;
      let bestFull: { id: string; dist: number } | null = null;
      let bestCenter: { id: string; dist: number } | null = null;
      for (const id of candidates) {
        const r = boxAt(id, finalView);
        if (!r) continue;
        const dist = Math.hypot((r.left + r.right) / 2 - centerX, (r.top + r.bottom) / 2 - centerY);
        if (isFullyOnscreen(r) && (!bestFull || dist < bestFull.dist)) bestFull = { id, dist };
        if (isMostlyOnscreen(r) && (!bestCenter || dist < bestCenter.dist)) {
          bestCenter = { id, dist };
        }
      }
      return bestFull?.id ?? bestCenter?.id ?? null;
    };
    const onscreenId = pickOnscreen();
    if (onscreenId) {
      if (restoringCamera) muteNextFocusPan();
      focusSoon(endSelector(onscreenId));
    } else {
      const fallback = '[data-card-main][tabindex="0"], [data-group-toggle][tabindex="0"]';
      focusFirstSoon([preferred[0] ? cardSelector(preferred[0]) : null, fallback]);
    }
  };

  const noSkills = !index.atlas.nodes.some((node) => node.kind === "skill");
  const chromeLayoutKey = `${chatPlace ?? ""}|${chatLayout.mapWidth}|${chatLayout.mapHeight}|${chatLayout.width}|${chatLayout.height}|${chatLayout.covers?.width ?? 0}|${chatLayout.covers?.height ?? 0}|${panelExpanded ? 1 : 0}|${resizeNonce}|${mapFocus?.kind ?? ""}|${noSkills ? 1 : 0}`;
  useOnChange(chromeLayoutKey, invalidateMapChrome);

  useOnChange(reveal, (request) => {
    if (!request) return;
    if (request.origin === "chat") {
      const ui = useUi.getState();
      const inActiveChatFocus =
        ui.mapFocus?.kind === "chat" && ui.mapFocus.nodeIds.includes(request.id);
      if (inActiveChatFocus && chatRevealPending.current) return;
      const before = saveView();
      const moved = centreOn(request.id);
      if (
        moved &&
        (lastLiveChatOriginView.current === null ||
          lastLiveChatOriginView.current.seq !== manualCameraSeq() ||
          lastLiveChatOriginView.current.turnId !== request.turnId)
      ) {
        lastLiveChatOriginView.current = {
          ...before,
          ...(request.turnId ? { turnId: request.turnId } : {}),
        };
      }
      return;
    }
    if (centreOn(request.id)) {
      noteManualCameraMove();
      lastLiveChatOriginView.current = null;
    }
  });
  useOnChange(fitNonce, () => {
    noteManualCameraMove();
    lastLiveChatOriginView.current = null;
    const collapsingSheet = prevPanelExpanded.current && !panelExpanded;
    if (collapsingSheet) {
      suppressPanelNudge.current = true;
      window.setTimeout(
        () => fitNodesToSafeArea(flow, undefined, { duration: MOVE_MS }),
        Math.max(32, motionMs(DUR_SLOW)),
      );
    } else {
      fitNodesToSafeArea(flow, undefined, { duration: MOVE_MS });
    }
  });
  useOnChange(mapFocus, (next) => {
    const prev = prevFocusRef.current;
    prevFocusRef.current = next;
    const restoredFromChat = focusRestoreNonce !== prevRestoreNonceRef.current;
    prevRestoreNonceRef.current = focusRestoreNonce;

    const preferred = consumeFocusClearFocus();
    const leavingChat = prev?.kind === "chat" && next?.kind !== "chat";
    if (leavingChat || next === null) lastLiveChatOriginView.current = null;
    if (leavingChat) chatRevealPending.current = false;

    // Clearing a focus, or going back from Chat's to the one before it. A manual switch from Chat
    // to Problems or a lens drops the view saved before Chat's instead.
    if (next === null || (leavingChat && restoredFromChat)) {
      const beforeChat = leavingChat ? preChatHighlightView.current : null;
      const beforeProblems = next === null ? preProblemsView.current : null;
      preChatHighlightView.current = null;
      if (next === null) preProblemsView.current = null;
      // The bar is closing or renamed by now, so the controls may need less room than they did.
      const view = restoreView(beforeChat) ?? restoreView(beforeProblems) ?? nudgeForTopChrome();
      if (preferred) restoreFocusToOnscreenCard(preferred, view ?? restingView(), view !== null);
      return;
    }
    if (leavingChat) preChatHighlightView.current = null;

    // Entering Problems mode (not restored from Chat).
    if (next.kind === "problems" && prev?.kind !== "problems") {
      const matching = (id: string) => {
        const node = index.nodes.get(id);
        return node !== undefined && matchesHighlight(index, node, "problems");
      };
      // A folded group stands in for its matching skills.
      const matches = [...ends.keys()].filter((id) =>
        foldedIds.has(id) ? (groups.get(id)?.ids.some(matching) ?? false) : matching(id),
      );
      if (matches.length === 0) return;
      const chrome = readMapChrome();
      const vp = restingView();
      const anyInView =
        chrome !== null &&
        matches.some((id) => {
          const box = boxAt(id, vp);
          return (
            box !== null &&
            isBoxClearOfChrome(chrome.pane, chrome.overlays, chrome.chat, chrome.pill, box)
          );
        });
      if (anyInView) {
        preProblemsView.current = null;
        return;
      }
      preProblemsView.current = saveView();
      fitNodesToSafeArea(
        flow,
        matches.map((id) => ({ id })),
        {
          // Never shrink labels past readable to fit every match; F still fits the whole map.
          minZoom: Math.min(READABLE_ZOOM, vp.zoom),
          maxZoom: vp.zoom,
          duration: MOVE_MS,
        },
      );
      return;
    }

    // Entering Lens mode: the camera stays put, apart from making room for a bar that wrapped.
    if (next.kind === "lens") {
      preChatHighlightView.current = null;
      preProblemsView.current = null;
    }
  });
  useOnChange(chatRevealNodes, (request) => {
    if (!request || request.ids.length === 0) return;
    const targets = [...new Set(request.ids.map((id) => folded.get(id) ?? id))].filter((id) =>
      ends.has(id),
    );
    if (targets.length === 0) return;
    const collapsingSheet = prevPanelExpanded.current && !panelExpanded;
    chatRevealPending.current = true;
    const runReveal = () => {
      chatRevealPending.current = false;
      const liveOrigin =
        lastLiveChatOriginView.current !== null &&
        lastLiveChatOriginView.current.turnId !== undefined &&
        lastLiveChatOriginView.current.turnId === request.turnId &&
        lastLiveChatOriginView.current.seq === manualCameraSeq()
          ? lastLiveChatOriginView.current
          : null;
      lastLiveChatOriginView.current = null;
      if (!preChatHighlightView.current && liveOrigin !== null) {
        preChatHighlightView.current = liveOrigin;
      }
      const chrome = readMapChrome(true);
      const vp = restingView();
      if (chrome) {
        const allClear = targets.every((id) => {
          const box = boxAt(id, vp);
          return (
            box !== null &&
            isBoxClearOfChrome(chrome.pane, chrome.overlays, chrome.chat, chrome.pill, box)
          );
        });
        if (allClear) return;
      }
      if (!preChatHighlightView.current) preChatHighlightView.current = saveView();
      frameCards(targets);
    };
    if (collapsingSheet) {
      suppressPanelNudge.current = true;
      timers.schedule("chat-reveal", runReveal, Math.max(32, motionMs(DUR_SLOW)));
    } else {
      requestAnimationFrame(runReveal);
    }
  });
  useOnChange(focusStep?.nonce ?? 0, (stepNonce) => {
    if (stepNonce === 0) {
      timers.clear("step-arrive");
      return;
    }
    const currentStep = useUi.getState().focusStep;
    if (!currentStep) {
      timers.clear("step-arrive");
      return;
    }
    dropHover();
    const moved = centreOn(currentStep.id, MOVE_MS);
    const holdMs = moved ? motionMs(DUR_BASE) : 0;
    if (holdMs > 0) {
      timers.schedule("step-arrive", () => setSettledStepNonce(stepNonce), holdMs);
    } else {
      timers.clear("step-arrive");
      setSettledStepNonce(stepNonce);
    }
  });
  // Ticks once a side panel settles at a new width. After an eased change the map glides the lanes,
  // their names and the focused or selected card back into view, as one move; instant changes were
  // already followed on resize.
  useOnChange(resizeNonce, () => {
    const { held, panned } = easedResize.current;
    easedResize.current = { held: false, panned: false };
    if (!held) return;
    const slid = slideForWidth();
    if (panned) {
      noteTopChrome();
      return;
    }
    settleAt(slid ?? restingView(), topRoomNow(), DUR_MID);
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest(".react-flow")) {
      ensureElementVisible(active, DUR_MID);
      return;
    }
    const id = useUi.getState().selectedId;
    const targetId = id === null ? null : (folded.get(id) ?? id);
    if (targetId) ensureVisible(targetId, DUR_MID);
  });
  // Chat that closes or moves leaves a card under a pointer that has not.
  useOnChange(chatPlace, () => suppressCardHover());
  useOnChange(panelExpanded, (next) => {
    prevPanelExpanded.current = next;
    if (suppressPanelNudge.current) {
      suppressPanelNudge.current = false;
      return;
    }
    // Wait for the mobile sheet's 320 ms (`--dur-slow`) height transition before nudging the
    // focused card back into view.
    window.setTimeout(
      () => {
        const ui = useUi.getState();
        const mapHasFocus = document.activeElement?.closest(".react-flow") !== null;
        const id = mapHasFocus
          ? (ui.cardFocusId ?? ui.selectedId)
          : (ui.selectedId ?? ui.cardFocusId);
        if (id) ensureVisible(id);
      },
      Math.max(32, motionMs(DUR_SLOW)),
    );
  });

  useOnChange(toastKey, (next) => {
    if (!next) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest(".react-flow")) {
      requestAnimationFrame(() => ensureElementVisible(active));
    }
  });

  useElementResize(containerRef, () => {
    if (!ready || suppressPanelNudge.current) return;
    const { panelWidthAnimating, chatWidthAnimating } = useUi.getState();
    if (panelWidthAnimating || chatWidthAnimating) {
      easedResize.current.held = true;
      return;
    }
    const slid = slideForWidth();
    if (slid) moveViewport(flow, slid, 0);
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest(".react-flow")) {
      ensureElementVisible(active, 0);
      return;
    }
    const id = useUi.getState().selectedId;
    const targetId = id === null ? null : (folded.get(id) ?? id);
    if (targetId) ensureVisible(targetId, 0);
  });
  // The controls wrap when the map narrows, and notices come and go beside or below them.
  useElementResize(topChromeRef, () => {
    if (!ready) return;
    const { panelWidthAnimating, chatWidthAnimating } = useUi.getState();
    const easing = panelWidthAnimating || chatWidthAnimating;
    if (easing) easedResize.current.held = true;
    requestAnimationFrame(() => void (easing ? measureTopChrome() : nudgeForTopChrome()));
  });

  const initialView = async (instance: ReactFlowInstance) => {
    const { selectedId: startId } = useUi.getState();
    await instance.fitView(FIT);
    if (instance.getZoom() < READABLE_ZOOM) {
      const bounds = graphBounds.empty ? instance.getNodesBounds(instance.getNodes()) : graphBounds;
      const chrome = readMapChrome(true);
      const noticePad = chrome
        ? topObstructionBottom(chrome.overlays, chrome.pane, chrome.pane.left, chrome.pane.right) +
          16
        : 0;
      await instance.setViewport({
        x: EDGE_PAD - bounds.x * READABLE_ZOOM,
        y: Math.max(TOP_PAD, noticePad) - bounds.y * READABLE_ZOOM,
        zoom: READABLE_ZOOM,
      });
    } else {
      fitNodesToSafeArea(instance);
    }
    noteTopChrome();
    sideRoom.current = { width: containerRef.current?.clientWidth ?? 0, slide: null };
    setReady(true);
    onReady();
    const focused = document.activeElement?.getAttribute("data-card-main");
    // A deep link keeps the usual view and pans only if its node would be out of sight. Its card
    // may still be inside a group that is unfolding, so it is looked up a frame later.
    const keep = focused ?? startId;
    if (keep) requestAnimationFrame(() => ensureVisible(keep, 0));
  };

  /**
   * Where arrow keys measure from and to. A group's header spans its frame, so it counts as
   * straight above or below every card in it, and moving down from it lands in the first column.
   */
  function focusPoint(id: string): { x: number; y: number; left: number; right: number } | null {
    const width = frameW.get(id);
    if (width !== undefined) {
      const box = target.get(id);
      if (!box) return null;
      const x = box.x + FRAME_PAD + CARD_SIZE.skill.w / 2;
      return { x, y: box.y + GROUP_HEAD / 2, left: box.x, right: box.x + width };
    }
    const centre = centreOf(id);
    return centre ? { ...centre, left: centre.x, right: centre.x } : null;
  }

  /** Moves keyboard focus to the nearest card or group header in the arrow's direction. */
  function moveFocus(from: string, key: string): boolean {
    const direction = DIRECTIONS[key];
    const origin = focusPoint(from);
    if (!direction || !origin) return false;
    const [dx, dy] = direction;
    let best: { id: string; score: number } | null = null;
    for (const id of [...visuals.keys(), ...frameW.keys()]) {
      if (id === from) continue;
      const point = focusPoint(id);
      if (!point) continue;
      const along = (point.x - origin.x) * dx + (point.y - origin.y) * dy;
      const across =
        dy !== 0
          ? Math.max(0, point.left - origin.x, origin.x - point.right)
          : Math.abs(point.y - origin.y);
      if (along <= 8) continue;
      const score = along + across * 2.5;
      if (!best || score < best.score) best = { id, score };
    }
    if (!best) return false;
    document.querySelector<HTMLElement>(endSelector(best.id))?.focus({ preventScroll: true });
    return true;
  }
  const focusResetKey =
    mapFocus === null
      ? ""
      : mapFocus.kind === "lens"
        ? `lens:${mapFocus.provider}`
        : mapFocus.kind === "problems"
          ? "problems"
          : `chat:${mapFocus.nodeIds.join(",")}`;

  const bindContainer = (el: HTMLDivElement | null) => {
    containerRef.current = el;
    if (!el) return;
    const stop = observeMapChrome(el, topChromeRef);
    return () => {
      stop();
      containerRef.current = null;
    };
  };

  return (
    <div
      ref={bindContainer}
      className="relative h-full"
      data-filtering={filtering}
      data-chat-highlight={chatFocus !== null}
      data-hovering={chatFocus === null ? undefined : hoveredId !== null}
      data-ready={ready}
    >
      <div
        className={`h-full transition-opacity duration-(--dur-base) ${ready ? "opacity-100" : "opacity-0"}`}
        onPointerLeave={finishLeave}
      >
        <ReactFlow
          ref={bindFlowEnter}
          nodes={nodes}
          edges={NO_EDGES}
          nodeTypes={NODE_TYPES}
          onInit={(instance) => void initialView(instance)}
          minZoom={0.2}
          maxZoom={1.75}
          nodesDraggable={false}
          paneDragThreshold={4}
          nodesConnectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          elementsSelectable={false}
          disableKeyboardA11y
          zoomOnDoubleClick={false}
          deleteKeyCode={null}
          proOptions={PRO_OPTIONS}
          aria-label="Map of skills, instruction files, MCP servers, tools and providers. Tab reaches one card; arrow keys move between cards."
          onPaneClick={() => {
            finishLeave();
            select(null);
            clearFocusStep();
          }}
          onMoveStart={(event) => {
            if (event) {
              noteManualCameraMove();
              lastLiveChatOriginView.current = null;
              const { panelWidthAnimating, chatWidthAnimating } = useUi.getState();
              if (panelWidthAnimating || chatWidthAnimating) easedResize.current.panned = true;
            }
          }}
        >
          <Background variant={BackgroundVariant.Dots} gap={28} size={1.2} />
          <ViewportPortal>
            <EdgeLayer
              geometry={edgeGeometry}
              ends={ends}
              boxes={target}
              openGroups={openGroups}
              fadeBoxes={fadeBoxes}
              resetRef={layout}
              resetKey={focusResetKey}
            />
          </ViewportPortal>
        </ReactFlow>
      </div>
      {/* Top-left aligned controls; notices sit to their right on wide canvases and wrap below on narrow ones.
          On Windows/Linux desktop when Chat is not docked, reserve right padding for the 172 px floating window controls. */}
      <div
        ref={topChromeRef}
        className={`pointer-events-none absolute inset-x-[12px] top-[12px] z-10 flex flex-wrap items-start justify-start gap-[8px] ${
          desktop &&
          desktop.platform !== "macos" &&
          !(chatVisible && chatLayout.presentation === "docked")
            ? "pr-[172px]"
            : ""
        }`}
      >
        <div
          className={`pointer-events-auto max-w-full shrink-0 transition-opacity duration-(--dur-base) ${
            ready || index.atlas.nodes.length === 0 ? "opacity-100" : "opacity-0"
          }`}
        >
          <GraphControls
            index={index}
            stale={stale}
            chatLayout={chatLayout}
            panelExpanded={panelExpanded}
            workspaceMenu={workspaceMenu}
          />
        </div>
        {/* A phone shows both at the top of its sheet instead, in MobileMapNotice. */}
        {chatLayout.presentation === "mobile-tab" ? null : (
          <>
            {/* An empty machine gets the centred setup card instead. */}
            {noSkills && index.atlas.nodes.length > 0 ? (
              <div data-map-notice className="min-w-0 max-w-full">
                <NoSkillsOnMap index={index} />
              </div>
            ) : null}
            <MapFocusBar index={index} />
          </>
        )}
      </div>
      <OffscreenCue
        index={index}
        away={previewAway}
        boxesOf={boxesOf}
        roomAt={roomAt}
        onReveal={revealPreviewed}
      />
      <FocusAnnouncer index={index} />
    </div>
  );
}

export function MobileMapNotice({ index }: { index: AtlasIndex }) {
  const mapFocus = useUi((state) => state.mapFocus);
  const selectedId = useUi((state) => state.selectedId);
  const noSkillsInInspector =
    selectedId !== null && !index.atlas.nodes.some((node) => node.kind === "skill");
  const open = mapFocus !== null || noSkillsInInspector;
  return (
    <div className="shrink-0 md:hidden">
      <Fold open={open}>
        <div className="flex flex-col gap-1.5 border-b border-hairline bg-surface px-3 py-1.5">
          {noSkillsInInspector ? <NoSkillsOnMap index={index} inline /> : null}
          <MapFocusBar index={index} inline />
        </div>
      </Fold>
    </div>
  );
}

/** Opens Chat with the setup request ready to send; with no agent CLI, Chat says what to install. */
function askAgentToSetUp(): void {
  useChatStore.getState().openComposer(CHAT_SETUP_PROMPT);
}

const openSetupPreferences = () => useUi.getState().openPreferences("looks");
const openWhereWeLooked = () => useUi.getState().openPreferences("looked");

function NoSkillsOnMap({ index, inline = false }: { index: AtlasIndex; inline?: boolean }) {
  const agent = useChatAgent((state) => state.label);
  const providers = index.atlas.nodes
    .filter((node) => node.kind === "provider")
    .map((node) => PROVIDER_LABEL[node.provider]);
  const summary =
    providers.length > 0
      ? `${providers.join(", ")} mapped · no skills found yet.`
      : "No skills mapped yet.";
  return (
    // A banner along the top, so the providers and files that were found stay visible.
    <div
      className={
        inline
          ? "flex flex-wrap items-center justify-between gap-2 text-[0.84375rem] text-ink-secondary"
          : "pointer-events-auto flex w-fit max-w-full flex-wrap items-center justify-center gap-x-2.5 gap-y-1.5 rounded-lg border border-hairline bg-surface px-3 py-1 text-[0.8125rem] text-ink-secondary shadow-popover"
      }
      role="status"
    >
      <span className="min-w-0" title={`Skill Atlas looks in ${firstSkillsFolder(index.atlas)}`}>
        {summary}
      </span>
      {/* Narrow maps and the phone's sheet keep one button; Preferences holds the rest. */}
      <span
        className={`flex flex-wrap items-center gap-1.5 ${inline ? "hidden" : "@max-[640px]/map:hidden"}`}
      >
        <Button data-preferences-opener onClick={openSetupPreferences}>
          Add folder…
        </Button>
        <Button onClick={askAgentToSetUp}>
          {agent ? `Ask ${agent} to set this up` : "Ask an agent to set this up"}
        </Button>
        <Button variant="ghost" data-preferences-opener onClick={openWhereWeLooked}>
          Where we looked
        </Button>
      </span>
      <span className={inline ? "inline-flex" : "hidden @max-[640px]/map:inline-flex"}>
        <Button data-preferences-opener onClick={openSetupPreferences}>
          Set up…
        </Button>
      </span>
    </div>
  );
}

export function GraphView(props: GraphViewProps) {
  return (
    <ReactFlowProvider>
      <GraphCanvas {...props} />
    </ReactFlowProvider>
  );
}
