import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { hasFiles } from "../../shared/atlas.ts";
import { ChatAnnouncer } from "../features/chat/ChatAnnouncer.tsx";
import { focusOrder, nextFocusStep } from "../features/graph/focusOrder.ts";
import { GraphView, MobileMapNotice } from "../features/graph/GraphView.tsx";
import { notePointerMove, requestFocusClearFocus } from "../features/graph/hoverGuard.ts";
import { OverviewPanel } from "../features/overview/OverviewPanel.tsx";
import { reportError } from "../shared/api/report.ts";
import { useAtlas } from "../shared/hooks/useAtlas.ts";
import { useFocusRescue } from "../shared/hooks/useFocusRescue.ts";
import { useOnChange } from "../shared/hooks/useOnChange.ts";
import { usePresence } from "../shared/hooks/usePresence.ts";
import { useReadingHistory } from "../shared/hooks/useReadingHistory.ts";
import { useSelectionStillExists } from "../shared/hooks/useSelectionStillExists.ts";
import { OPEN_POPUP, useShortcuts } from "../shared/hooks/useShortcuts.ts";
import { useValidFilters } from "../shared/hooks/useValidFilters.ts";
import { useWindowHeight, useWindowWidth } from "../shared/hooks/useWindowWidth.ts";
import { useChatStore } from "../shared/state/chatStore.ts";
import { inspectorScrollKey, useUi } from "../shared/state/ui.ts";
import { Button } from "../shared/ui/Button.tsx";
import { FindingStepperBar, stepOpenFinding } from "../shared/ui/FindingCallout.tsx";
import { trackPanelFade } from "../shared/ui/panelFade.ts";
import { ScrollBox } from "../shared/ui/ScrollBox.tsx";
import { ToastRegion, undoLatest } from "../shared/ui/Toasts.tsx";
import type { AtlasIndex } from "../shared/utils/atlasIndex.ts";
import { computeChatLayout, type ChatLayout } from "../shared/utils/chatLayout.ts";
import { copyNodeForChat, copySummaryForChat } from "../shared/utils/clipboard.ts";
import { desktop, DESKTOP_TITLEBAR_HEIGHT_PX } from "../shared/utils/desktop.ts";
import {
  CHAT_TOGGLE,
  closeDetails,
  focusFirstSoon,
  focusSoon,
  revealBelowSticky,
} from "../shared/utils/focus.ts";
import { DUR_BASE, DUR_MID } from "../shared/utils/motion.ts";
import {
  effectiveFilter,
  orderedSummaryFindings,
  summaryFindings,
} from "../shared/utils/ledger.ts";
import { PANEL_MIN, widestPanel } from "../shared/utils/panelWidth.ts";
import { selectedQuote } from "../shared/utils/quote.ts";
import { EarlyTyping } from "./EarlyTyping.tsx";
import { hasProjects, usePanels, warmPanelFor, warmPanelsWhenIdle } from "./panels.ts";

const KEY_STEP = 32;

function ResizeHandle() {
  const stored = useUi((state) => state.panelWidthOverride ?? state.panelWidth);
  const setStored = useUi((state) => state.setPanelWidth);
  const togglePanelWide = useUi((state) => state.togglePanelWide);
  const panelResized = useUi((state) => state.panelResized);
  const windowWidth = useWindowWidth();
  const max = widestPanel(windowWidth);
  if (max <= PANEL_MIN + 8) return null;
  const width = Math.min(stored, max);
  const setWidth = (next: number, animate = false) =>
    setStored(Math.min(next, widestPanel(window.innerWidth)), { animate });

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      setWidth(event.clientX);
    }
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) panelResized();
  };
  // Keyboard steps ease like the double-click presets; the map follows once the width settles.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowRight") setWidth(width + KEY_STEP, true);
    else if (event.key === "ArrowLeft") setWidth(width - KEY_STEP, true);
    else if (event.key === "Home") setWidth(PANEL_MIN, true);
    else if (event.key === "End") setWidth(max, true);
    else return;
    event.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the side panel"
      aria-valuemin={PANEL_MIN}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize. Double-click to switch between narrow and wide."
      className="group absolute inset-y-0 left-full z-20 hidden w-2.5 cursor-col-resize touch-none focus-visible:outline-none md:block"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={() => togglePanelWide(window.innerWidth)}
      onKeyDown={onKeyDown}
    >
      <span className="absolute inset-y-0 left-0 w-px bg-transparent transition-[width,background-color] duration-(--dur-base) group-hover:bg-control-edge group-focus-visible:w-[3px] group-focus-visible:bg-ink-primary group-active:w-[2px] group-active:bg-ink-primary" />
    </div>
  );
}

function ChatDockedResizeHandle({ layout, lowered }: { layout: ChatLayout; lowered: boolean }) {
  const setChatDockedWidth = useUi((state) => state.setChatDockedWidth);
  const toggleChatDockedWide = useUi((state) => state.toggleChatDockedWide);
  const chatRailResized = useUi((state) => state.chatRailResized);
  const setChatResizing = useUi((state) => state.setChatResizing);
  const draggingRef = useRef(false);

  if (layout.maxW <= layout.minW + 8) return null;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    draggingRef.current = true;
    setChatResizing(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      setChatDockedWidth(Math.min(window.innerWidth - event.clientX, layout.maxW), {
        animate: false,
      });
    }
  };
  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId) || draggingRef.current) {
      draggingRef.current = false;
      setChatResizing(false);
      chatRailResized();
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      setChatDockedWidth(Math.min(layout.maxW, layout.width + KEY_STEP), { animate: true });
    } else if (event.key === "ArrowRight") {
      setChatDockedWidth(Math.max(layout.minW, layout.width - KEY_STEP), { animate: true });
    } else if (event.key === "Home") {
      setChatDockedWidth(layout.minW, { animate: true });
    } else if (event.key === "End") {
      setChatDockedWidth(layout.maxW, { animate: true });
    } else {
      return;
    }
    event.preventDefault();
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize chat width"
      aria-valuemin={layout.minW}
      aria-valuemax={layout.maxW}
      aria-valuenow={layout.width}
      tabIndex={0}
      title="Drag to resize. Double-click to switch between compact and wide."
      className={`group absolute right-full z-20 hidden w-2.5 cursor-col-resize touch-none focus-visible:outline-none md:block ${
        lowered ? "top-[32px] bottom-0" : "inset-y-0"
      }`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={() => toggleChatDockedWide(layout.maxW)}
      onKeyDown={onKeyDown}
    >
      <span
        className={`absolute bottom-0 w-px bg-transparent transition-[width,background-color] duration-(--dur-base) group-hover:bg-control-edge group-focus-visible:w-[3px] group-focus-visible:bg-ink-primary group-active:w-[2px] group-active:bg-ink-primary ${
          lowered ? "top-[12px] -right-px" : "top-0 right-0"
        }`}
      />
    </div>
  );
}

/** Docked Chat. Its rail eases open and shut while the map holds still, as it does for a preset. */
function ChatRail({
  index,
  layout,
  open,
  swapped,
}: {
  index: AtlasIndex;
  layout: ChatLayout;
  open: boolean;
  /** Chat only changed place, so the rail takes or leaves its full width at once. */
  swapped: boolean;
}) {
  const chatWidthAnimating = useUi((state) => state.chatWidthAnimating);
  const chatRailToggled = useUi((state) => state.chatRailToggled);
  const chatWidthSettled = useUi((state) => state.chatWidthSettled);
  const { ChatPanel } = usePanels();
  const { mounted, phase } = usePresence(open, swapped ? 0 : DUR_MID);
  const [docked, setDocked] = useState(layout);
  if (open && docked !== layout) setDocked(layout);
  useOnChange(open, () => {
    chatRailToggled();
    // The map measures its new width on the next frame, then glides.
    if (swapped) requestAnimationFrame(() => requestAnimationFrame(chatWidthSettled));
  });
  useOnChange(mounted, (shown) => {
    if (!shown && !swapped) chatWidthSettled();
  });
  if (!mounted || !ChatPanel) return null;
  const width = open ? layout.width : docked.width;
  const loweredBridge = desktop && desktop.platform !== "macos" ? desktop : null;
  return (
    <div
      data-phase={phase}
      data-width-animate={chatWidthAnimating}
      inert={!open || undefined}
      className={`chat-rail relative flex h-full w-(--chat-width) shrink-0 ${
        loweredBridge ? "flex-col bg-canvas" : "border-l border-hairline bg-surface"
      } ${swapped ? "content-fade" : ""}`}
      style={{ "--chat-width": `${width}px` } as CSSProperties}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "width") {
          chatWidthSettled();
        }
      }}
    >
      {open ? <ChatDockedResizeHandle layout={layout} lowered={loweredBridge !== null} /> : null}
      {loweredBridge ? (
        <div
          aria-hidden="true"
          title="Drag to move. Double-click to maximize."
          className="h-[32px] shrink-0 cursor-default bg-canvas select-none"
          onMouseDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            (event.detail >= 2
              ? loweredBridge.toggleMaximize
              : loweredBridge.startDragging)().catch((error: unknown) =>
              reportError("desktop-window", error),
            );
          }}
        />
      ) : null}
      <div
        className={`min-h-0 min-w-0 flex-1 overflow-clip ${
          loweredBridge ? "rounded-tl-xl border-t border-l border-hairline bg-surface" : ""
        }`}
      >
        <div className="chat-rail-body flex h-full flex-col">
          <ChatPanel index={index} layout={layout} presentation="docked" />
        </div>
      </div>
    </div>
  );
}

/** Chat over the map, floating or as its pill, which fades while docked Chat opens from it. */
function MapChat({
  index,
  layout,
  docked,
  swapped,
}: {
  index: AtlasIndex;
  layout: ChatLayout;
  docked: boolean;
  swapped: boolean;
}) {
  const { ChatPanel } = usePanels();
  const { mounted } = usePresence(!docked, swapped ? 0 : DUR_BASE);
  if (!mounted || !ChatPanel) return null;
  return <ChatPanel index={index} layout={layout} presentation="floating" />;
}

/**
 * The node whose card has focus. The letter shortcuts act on it before the selection, so they
 * follow the focus ring.
 */
function focusedNodeId(): string | null {
  return document.activeElement?.getAttribute("data-card-main") ?? null;
}

/** Opens Chat, quoting a passage selected in the side panel when there is one. */
function openChat(): void {
  const passage = selectedQuote();
  const chat = useChatStore.getState();
  if (passage === null) chat.openComposer();
  else chat.quote(passage);
}

function useAppShortcuts(index: AtlasIndex | null): void {
  const ui = useUi.getState;
  const selected = () => {
    const id = ui().selectedId;
    return id && index ? index.nodes.get(id) : undefined;
  };
  const target = () => {
    const id = focusedNodeId();
    return (id && index ? index.nodes.get(id) : undefined) ?? selected();
  };
  const step = (delta: -1 | 1) => {
    const { mapFocus, focusStep, stepFocusNode, openFindingId } = ui();
    const next = index ? nextFocusStep(index, mapFocus, focusStep?.id ?? null, delta) : null;
    if (next !== null) {
      stepFocusNode(next);
      return true;
    }
    if (index && openFindingId !== null) {
      return stepOpenFinding(index, delta);
    }
    return false;
  };

  useShortcuts([
    {
      key: "k",
      mod: true,
      global: true,
      run: () => {
        const popup = document.querySelector(OPEN_POPUP);
        if (!popup || ui().paletteOpen) {
          ui().setPaletteOpen(!ui().paletteOpen);
          return;
        }
        // Close the open menu first, so search alone holds focus.
        popup.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        setTimeout(() => ui().setPaletteOpen(true), 60);
      },
    },
    {
      key: "i",
      mod: true,
      global: true,
      run: () => {
        const state = ui();
        // Don't open or toggle Chat unseen behind a full-screen dialog such as the diagram lightbox.
        if (!state.paletteOpen && document.querySelector('[role="dialog"]:not(.toast)')) return;
        const fromPalette = state.paletteOpen;
        if (fromPalette) state.setPaletteOpen(false);
        const inChat =
          document.activeElement instanceof HTMLElement &&
          (document.activeElement.closest("[data-chat-panel]") !== null ||
            document.activeElement.getAttribute("data-early-typing") === "[data-chat-input]");
        const passage = inChat || fromPalette ? null : selectedQuote();
        if (passage !== null) {
          useChatStore.getState().quote(passage);
          return;
        }
        if (state.chatOpen && !state.chatMinimized) {
          const outcome = useChatStore.getState().dismiss();
          if (window.innerWidth < 768) {
            focusFirstSoon(['[data-sheet-tab="panel"]', CHAT_TOGGLE]);
          } else if (outcome === "minimized") {
            focusFirstSoon(["[data-chat-pill] button", CHAT_TOGGLE]);
          } else {
            focusSoon(CHAT_TOGGLE);
          }
        } else {
          useChatStore.getState().openComposer();
        }
      },
    },
    {
      key: "z",
      mod: true,
      global: true,
      run: () => {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          // Only trigger app Undo inside an empty chat composer; otherwise keep native text undo.
          if (!active.hasAttribute("data-chat-input") || active.value !== "") return false;
        } else if (active instanceof HTMLElement && active.isContentEditable) {
          return false;
        }
        return undoLatest();
      },
    },
    {
      key: ",",
      mod: true,
      global: true,
      run: () => {
        const state = ui();
        if (state.preferencesOpen) {
          state.closePreferences();
          return;
        }
        // A full-screen dialog such as the diagram lightbox keeps the keys to itself.
        if (!state.paletteOpen && document.querySelector('[role="dialog"]:not(.toast)')) return;
        state.openPreferences();
      },
    },
    { key: "/", run: () => ui().setPaletteOpen(true) },
    { key: "?", run: openChat },
    {
      key: "escape",
      // It checks for open popups itself, so it also works from a focused menu trigger.
      global: true,
      run: () => {
        // Silently clear any ephemeral map preview without swallowing Escape.
        if (ui().mapPreview) ui().clearMapPreview();
        // An open menu, popover or the search dialog takes Escape for itself. If Search is still
        // loading its code, close it here so Escape never stalls or hits a panel behind it.
        if (ui().paletteOpen) {
          if (!usePanels.getState().CommandPalette) ui().setPaletteOpen(false);
          return;
        }
        if (ui().preferencesOpen) {
          // Close here too so Escape works on the opening frame before Base UI attaches its listener.
          if (document.querySelector(`[data-preferences] ${OPEN_POPUP}`) === null) {
            ui().closePreferences();
          }
          return;
        }
        if (document.querySelector(OPEN_POPUP)) return;
        const chatPanel = document.activeElement?.closest("[data-chat-panel]");
        const chatLoading =
          ui().chatOpen &&
          !ui().chatMinimized &&
          !usePanels.getState().ChatPanel &&
          document.activeElement?.getAttribute("data-early-typing") === "[data-chat-input]";
        if (chatPanel || chatLoading) {
          if (chatPanel && useChatStore.getState().stop()) {
            chatPanel
              .querySelector<HTMLElement>("[data-chat-input]")
              ?.focus({ preventScroll: true });
            return;
          }
          const outcome = useChatStore.getState().dismiss();
          if (window.innerWidth < 768) {
            focusFirstSoon(['[data-sheet-tab="panel"]', CHAT_TOGGLE]);
          } else if (outcome === "minimized") {
            focusFirstSoon(["[data-chat-pill] button", CHAT_TOGGLE]);
          } else {
            focusSoon(CHAT_TOGGLE);
          }
          return;
        }
        const { selectedId, mapFocus, clearMapFocus } = ui();
        if (selectedId) {
          closeDetails();
        } else if (mapFocus) {
          // The bar leaves with whatever it holds, so focus inside it moves on to the map.
          if (index && document.activeElement?.closest("[data-map-focus-bar]")) {
            requestFocusClearFocus(focusOrder(index, mapFocus));
          }
          clearMapFocus({ restorePrior: true });
        }
      },
    },
    { key: "f", run: () => ui().requestFit() },
    { key: "[", run: () => step(-1) },
    { key: "]", run: () => step(1) },
    {
      key: "c",
      run: () => {
        if (!index) return;
        const node = target();
        if (node) {
          copyNodeForChat(index, node);
          return;
        }
        const findings = summaryFindings(index.atlas);
        const filter = effectiveFilter(findings, ui().findingFilter);
        const shown = orderedSummaryFindings(index.nodes, findings, filter);
        if (shown.length > 0) copySummaryForChat(index, shown, filter);
      },
    },
  ]);
}

function Unavailable({
  error,
  retrying,
  retry,
}: {
  error: boolean;
  retrying: boolean;
  retry: () => void;
}) {
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  if (!error) {
    return (
      <div className="grid h-full place-items-center px-6" role="status">
        <h1 className="sr-only">Skill Atlas</h1>
        <p className="text-ink-muted">Reading your skills…</p>
      </div>
    );
  }
  const restartDesktopServer = () => {
    if (!desktop || starting) return;
    setStarting(true);
    setStartError(null);
    void desktop
      .startLocalServer()
      .then(() => retry())
      .catch((cause: unknown) => {
        setStartError(
          typeof cause === "string" && cause.trim() !== ""
            ? cause.trim()
            : cause instanceof Error && cause.message.trim() !== ""
              ? cause.message.trim()
              : "Could not start the local server.",
        );
      })
      .finally(() => setStarting(false));
  };
  // Scrolls on its own, since the page does not: a short window or large text can make it tall.
  return (
    <ScrollBox
      className="h-full"
      contentClassName="flex min-h-full items-center justify-center p-4 sm:px-6"
    >
      <div className="max-w-md" role="alert">
        <h1 className="font-display text-xl font-semibold text-ink-primary">
          {desktop ? "Skill Atlas stopped" : "Skill Atlas is not running"}
        </h1>
        <p className="mt-2 text-ink-secondary">
          {desktop ? (
            "The local Skill Atlas server is not running. Start it again to reconnect."
          ) : (
            <>
              Open the Skill Atlas desktop app, or run{" "}
              <code className="font-mono text-[0.9em]">skill-atlas</code> in a terminal. This page
              reconnects automatically.
            </>
          )}
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {desktop ? (
            <Button variant="primary" aria-disabled={starting} onClick={restartDesktopServer}>
              {starting ? "Starting…" : "Restart server"}
            </Button>
          ) : null}
          <Button
            variant={desktop ? "secondary" : "primary"}
            aria-disabled={retrying}
            onClick={() => {
              if (!retrying) retry();
            }}
          >
            Try now
          </Button>
        </div>
        {startError ? (
          <p className="mt-2 text-[0.8125rem] text-ink-primary" role="alert">
            {startError}
          </p>
        ) : null}
        <p className="mt-2 text-[0.8125rem] text-ink-muted" role="status">
          {retrying ? "Trying now…" : "Waiting before the next try."}
        </p>
      </div>
    </ScrollBox>
  );
}

export function App() {
  const { index, unreachable, stale, retrying, retry } = useAtlas();
  const selectedId = useUi((state) => state.selectedId);
  const openFindingId = useUi((state) => state.openFindingId);
  const windowWidth = useWindowWidth();
  const windowHeight = useWindowHeight();
  const panelWidth = Math.min(
    useUi((state) => state.panelWidthOverride ?? state.panelWidth),
    widestPanel(windowWidth),
  );
  const panelWidthAnimating = useUi((state) => state.panelWidthAnimating);
  const panelWidthSettled = useUi((state) => state.panelWidthSettled);
  const panelExpanded = useUi((state) => state.panelExpanded);
  const setPanelExpanded = useUi((state) => state.setPanelExpanded);
  const setSummaryScroll = useUi((state) => state.setSummaryScroll);
  const setInspectorScroll = useUi((state) => state.setInspectorScroll);
  const chatOpen = useUi((state) => state.chatOpen);
  const chatMinimized = useUi((state) => state.chatMinimized);
  const chatMode = useUi((state) => state.chatMode);
  const chatDockedWidth = useUi((state) => state.chatDockedWidth);
  const chatPanelSize = useUi((state) => state.chatPanelSize);
  const chatResizing = useUi((state) => state.chatResizing);
  const chatEmpty = useChatStore((state) => state.messages.length === 0);
  const topChromeBottomPx = useUi((state) => state.topChromeBottomPx);
  const sheetFoldNonce = useUi((state) => state.sheetFoldNonce);
  const [landscapeSheetOverride, setLandscapeSheetOverride] = useState<boolean | null>(null);
  const [prevShortLandscapeKey, setPrevShortLandscapeKey] = useState<string | null>(null);
  const [prevSheetFoldNonce, setPrevSheetFoldNonce] = useState(sheetFoldNonce);
  const [prevChatPlace, setPrevChatPlace] = useState<ChatLayout["presentation"] | null>(null);
  const [chatSwapped, setChatSwapped] = useState(false);
  const {
    Inspector,
    ChatPanel,
    CommandPalette,
    MobileSheetHeader,
    Preferences,
    SetupCard,
    WorkspaceMenu,
  } = usePanels();
  useAppShortcuts(index);
  useReadingHistory(index);
  useSelectionStillExists(index);
  useFocusRescue(index);
  useValidFilters(index);

  if (!index) {
    return (
      <div className="flex h-full flex-col">
        <div className="min-h-0 flex-1">
          <Unavailable error={unreachable} retrying={retrying} retry={retry} />
        </div>
        <ToastRegion />
      </div>
    );
  }

  // What is on screen stays until the code of the panel that replaces it is here.
  const selected = selectedId && Inspector ? index.nodes.get(selectedId) : undefined;
  const openFinding =
    selected && openFindingId !== null
      ? (index.atlas.findings.find(
          (item) => item.id === openFindingId && item.nodeId === selected.id,
        ) ?? null)
      : null;
  const chatVisible = chatOpen && !chatMinimized && ChatPanel !== null;
  const hidePanel = index.atlas.nodes.length === 0 && !index.atlas.damagedCopy && !selected;
  const rootFontPx =
    typeof document === "undefined"
      ? 16
      : Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const contentHeight = Math.max(0, windowHeight - DESKTOP_TITLEBAR_HEIGHT_PX);
  const chatLayout = computeChatLayout({
    windowWidth,
    windowHeight: contentHeight,
    panelWidth: hidePanel ? 0 : panelWidth,
    chatMode,
    chatDockedWidth,
    chatPanelSize,
    chatOpen,
    chatMinimized,
    chatEmpty,
    rootFontPx,
    topChromeBottomPx,
  });
  const isMobile = chatLayout.presentation === "mobile-tab";
  const mobileChatActive = isMobile && chatVisible;
  const emptySetup = hidePanel && !mobileChatActive;
  const tightMobileChat =
    isMobile &&
    chatVisible &&
    (contentHeight < 500 || (contentHeight < 600 && rootFontPx >= 20) || rootFontPx >= 24);
  const shortLandscapeKey =
    isMobile && (contentHeight < 500 || tightMobileChat)
      ? chatVisible
        ? "chat"
        : selectedId !== null
          ? `item:${selectedId}`
          : null
      : null;
  if (prevShortLandscapeKey !== shortLandscapeKey) {
    setPrevShortLandscapeKey(shortLandscapeKey);
    setLandscapeSheetOverride(null);
  }
  if (prevSheetFoldNonce !== sheetFoldNonce) {
    setPrevSheetFoldNonce(sheetFoldNonce);
    if (shortLandscapeKey !== null) setLandscapeSheetOverride(false);
  }
  const effectivePanelExpanded =
    shortLandscapeKey !== null ? (landscapeSheetOverride ?? true) : panelExpanded;
  const toggleSheetExpanded = () => {
    const next = !effectivePanelExpanded;
    if (shortLandscapeKey !== null) setLandscapeSheetOverride(next);
    else setPanelExpanded(next);
  };
  const chatPlace = chatVisible ? chatLayout.presentation : null;
  const showDockedChat = chatPlace === "docked";
  if (prevChatPlace !== chatPlace) {
    setPrevChatPlace(chatPlace);
    setChatSwapped(prevChatPlace !== null && chatPlace !== null);
  }

  return (
    <div
      className="flex h-full flex-col-reverse md:flex-row"
      onPointerMove={(event) => notePointerMove(event.clientX, event.clientY)}
      onPointerOver={(event) => warmPanelFor(event.target)}
      onFocus={(event) => warmPanelFor(event.target)}
    >
      <h1 className="sr-only">Skill Atlas</h1>
      {/* The resize edge sits outside the scroller, so it stays put while the panel scrolls. On
          narrow screens flex-col-reverse keeps the map above the unified tabbed sheet and the
          toast docks inside the sheet so it never moves the sheet's top edge or covers the map. */}
      {emptySetup ? (
        <ToastRegion
          desktopMaxWidth={chatLayout.toast.maxWidth}
          desktopRight={chatLayout.toast.right}
          desktopBottom={chatLayout.toast.bottom}
          desktopDockInPanel={false}
          chatResizing={chatResizing}
        />
      ) : (
        <div
          data-expanded={effectivePanelExpanded}
          data-width-animate={panelWidthAnimating}
          className={`panel-shell relative flex w-full flex-col border-t border-hairline max-md:min-h-0 max-md:shrink max-md:overflow-hidden max-md:data-[expanded=true]:basis-[86%] md:w-(--panel-width) md:shrink-0 md:border-t-0 md:border-r ${
            index.atlas.nodes.length === 0 && !mobileChatActive
              ? "max-md:basis-[22%]"
              : "max-md:basis-[48%]"
          }`}
          style={{ "--panel-width": `${panelWidth}px` } as CSSProperties}
          onTransitionEnd={(event) => {
            if (event.target === event.currentTarget && event.propertyName === "width") {
              panelWidthSettled();
            }
          }}
        >
          <ResizeHandle />
          {isMobile && MobileSheetHeader ? (
            <MobileSheetHeader
              index={index}
              selected={selected}
              expanded={effectivePanelExpanded}
              onToggleExpanded={toggleSheetExpanded}
            />
          ) : null}
          {isMobile && !MobileSheetHeader ? (
            <div
              aria-busy="true"
              className="h-[45px] shrink-0 border-b border-hairline bg-canvas"
            />
          ) : null}
          {isMobile ? <MobileMapNotice index={index} /> : null}
          <div
            id={isMobile ? "sheet-tabpanel" : undefined}
            role={isMobile ? "tabpanel" : undefined}
            aria-labelledby={
              isMobile ? (mobileChatActive ? "sheet-tab-chat" : "sheet-tab-panel") : undefined
            }
            className="flex min-h-0 flex-1 flex-col overflow-hidden"
          >
            {mobileChatActive ? (
              <ChatPanel
                index={index}
                layout={chatLayout}
                presentation="mobile-tab"
                sheetExpanded={effectivePanelExpanded}
              />
            ) : (
              <>
                {openFinding ? <FindingStepperBar index={index} finding={openFinding} /> : null}
                <ScrollBox
                  fade="bottom"
                  className="min-h-0 flex-1"
                  viewportClassName="relative bg-canvas outline-none"
                  viewportTabIndex={-1}
                  viewportRender={
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- it only listens for focus moving inside, to keep it clear of the sticky bars
                    <aside
                      aria-label={selected ? "Details" : "Audit summary"}
                      aria-busy={(selectedId !== null && !Inspector) || undefined}
                      onFocus={(event) => {
                        // React portals (e.g. DiagramLightbox) bubble synthetic focus through the component tree; ignore targets outside the panel.
                        // Only reveal keyboard-driven focus: pointer clicks and text-selection drags are already in view and must not jump scroll.
                        if (
                          event.target instanceof HTMLElement &&
                          event.target !== event.currentTarget &&
                          event.currentTarget.contains(event.target) &&
                          event.target.matches(":focus-visible")
                        ) {
                          revealBelowSticky(event.currentTarget, event.target);
                        }
                      }}
                      onScroll={(event) => {
                        const top = event.currentTarget.scrollTop;
                        const state = useUi.getState();
                        if (!state.selectedId || !Inspector) {
                          setSummaryScroll(top);
                          return;
                        }
                        const openNode = index.nodes.get(state.selectedId);
                        const readingFile =
                          openNode !== undefined && hasFiles(openNode) && state.tab === "read";
                        if (
                          !readingFile ||
                          event.currentTarget.querySelector(
                            '[data-reader-root]:not([aria-busy="true"])',
                          )
                        ) {
                          setInspectorScroll(inspectorScrollKey(state), top);
                        }
                      }}
                    />
                  }
                >
                  {/* Keyed by view, so only a switch between the summary and details fades in. */}
                  <div
                    key={selected ? "details" : "summary"}
                    ref={trackPanelFade}
                    className="panel-in"
                  >
                    {selected && Inspector ? (
                      <Inspector index={index} node={selected} />
                    ) : (
                      <OverviewPanel index={index} />
                    )}
                  </div>
                </ScrollBox>
              </>
            )}
          </div>
          <ToastRegion
            desktopMaxWidth={chatLayout.toast.maxWidth}
            desktopRight={chatLayout.toast.right}
            desktopBottom={chatLayout.toast.bottom}
            desktopDockInPanel={chatLayout.toast.dockInLeftPanel}
            chatResizing={chatResizing}
          />
        </div>
      )}
      {/* With a card open, the panel's composited scrollers come before the map, so Chromium tests
          each piece of the map against them on every frame. A layer of its own ends that. Kept on
          with no card open, it slows hovering, and `transform` would turn the map's text grey. */}
      <main
        aria-label="Map"
        className={`@container/map relative min-h-0 min-w-0 flex-1 overflow-hidden max-md:min-h-[118px] max-md:[@media(max-height:499px)]:min-h-[76px] ${selected ? "will-change-[opacity]" : ""}`}
      >
        <GraphView
          index={index}
          stale={stale}
          chatLayout={chatLayout}
          panelExpanded={effectivePanelExpanded}
          onReady={warmPanelsWhenIdle}
          workspaceMenu={
            WorkspaceMenu && hasProjects(index.atlas) ? <WorkspaceMenu index={index} /> : null
          }
        />
        {SetupCard && index.atlas.nodes.length === 0 ? <SetupCard index={index} /> : null}
        {isMobile ? null : (
          <MapChat
            index={index}
            layout={chatLayout}
            docked={showDockedChat}
            swapped={chatSwapped}
          />
        )}
      </main>
      {isMobile ? null : (
        <ChatRail index={index} layout={chatLayout} open={showDockedChat} swapped={chatSwapped} />
      )}
      {chatOpen ? <ChatAnnouncer /> : null}
      {CommandPalette ? <CommandPalette index={index} /> : null}
      {Preferences ? <Preferences index={index} /> : null}
      <EarlyTyping />
    </div>
  );
}
