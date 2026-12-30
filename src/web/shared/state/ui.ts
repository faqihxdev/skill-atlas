import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { ProviderId, Severity } from "../../../shared/atlas.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import {
  CHAT_DOCK_DEFAULT_WIDTH,
  CHAT_DOCK_WIDE_WIDTH,
  CHAT_FLOAT_DEFAULT,
  CHAT_MAX_HEIGHT,
  CHAT_MAX_WIDTH,
  CHAT_MIN_HEIGHT,
  CHAT_MIN_WIDTH,
  clampDockedWidth,
  type ChatMode,
  type ChatPanelSize,
} from "../utils/chatLayout.ts";
import { DUR_FAST, DUR_MID, motionMs, prefersReducedMotion } from "../utils/motion.ts";
import {
  isPanelWide,
  PANEL_DEFAULT,
  PANEL_MAX,
  PANEL_MIN,
  widePanelTarget,
  widestPanel,
} from "../utils/panelWidth.ts";

export type Theme = "system" | "dark" | "light";
export type InspectorTab = "read" | "details" | "findings";
export type FindingFilter = Severity | "all";

export type MapFocus =
  | { kind: "problems" }
  | { kind: "lens"; provider: ProviderId }
  | { kind: "chat"; nodeIds: string[]; label: string };

/** Prior non-chat focus temporarily superseded by a Chat highlight. */
export type SavedMapFocus = Exclude<MapFocus, { kind: "chat" }>;

export interface FocusStep {
  /** Exact atlas node ID currently stepped to (not a raw array index). */
  id: string;
  /** Bumped on every explicit step press so re-stepping replays the arrival cue. */
  nonce: number;
}

export type PreviewSource = "chat" | "inspector";

/** Sections of Preferences a link can open it at. */
export type PreferencesSection =
  | "workspaces"
  | "chat"
  | "looks"
  | "looked"
  | "checks"
  | "desktop"
  | "agent";

interface MapPreview {
  /** Exact atlas node IDs, or "group:..." IDs for group fold/unfold chips. */
  nodeIds: readonly string[];
  source: PreviewSource;
}

interface RevealRequest {
  id: string;
  nonce: number;
  /** Live Chat tool calls must not count as manual user camera moves. */
  origin: "user" | "chat";
  /** Scopes live Chat camera origin adoption to the same assistant turn. */
  turnId?: string;
}

interface OpenFile {
  path: string;
  /** Line to scroll to and mark. */
  line: number | null;
  /** Heading anchor or title to scroll to and mark when no line number is given. */
  section: string | null;
  /** Optional explicit view mode (`true` for Source, `false` for Rendered). */
  source?: boolean | null;
  /** Moves keyboard focus to the marked block; live background chat opens keep focus in the composer. */
  focus?: boolean;
  /** Query words from an "Inside files" search hit, highlighted inside the hit block. */
  terms: string[];
  /** Bumped on each explicit open so re-opening the same line scrolls back to it. */
  nonce: number;
}

interface BackEntry {
  nodeId: string;
  path: string | null;
  line: number | null;
  section?: string | null;
  /** Set when the file was being read as Source. */
  source?: boolean;
  terms: string[];
  tab: InspectorTab;
  scrollTop: number;
  label: string;
  /** Href of the originating link in Markdown, used to restore focus when the sticky bar scrolls away. */
  focusHref?: string;
}

interface LinkTarget {
  nodeId: string;
  path: string | null;
  line?: number | null;
  section?: string | null;
  source?: boolean | null;
  focus?: boolean;
  terms?: readonly string[];
  tab?: InspectorTab;
  reveal?: boolean;
  revealOrigin?: "user" | "chat";
  revealTurnId?: string;
}

interface AtlasNavState {
  atlasNav: true;
  depth: number;
  nodeId: string | null;
  path: string | null;
  line: number | null;
  section?: string | null;
  source?: boolean;
  terms?: string[];
  tab: InspectorTab;
  scrollTop: number;
  backStack?: BackEntry[];
}

const VALID_PROVIDERS: ReadonlySet<string> = new Set<ProviderId>([
  "claude",
  "codex",
  "antigravity",
  "gemini",
  "opencode",
  "cursor",
]);

function isTheme(value: unknown): value is Theme {
  return value === "system" || value === "dark" || value === "light";
}

const MAX_RECENT = 5;

function pushRecent(list: readonly string[], id: string | null): string[] {
  if (!id) return list as string[];
  if (list[0] === id) return list as string[];
  return [id, ...list.filter((other) => other !== id)].slice(0, MAX_RECENT);
}

interface PersistedUi {
  theme: Theme;
  lens: ProviderId | null;
  foldedGroups: string[];
  recentIds: string[];
  panelWidth: number;
  showDismissed: boolean;
  orientationDismissed: boolean;
  chatMode: ChatMode;
  chatDockedWidth: number;
  chatPanelSize: ChatPanelSize;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function clampChatSize(size: Partial<ChatPanelSize> | undefined): ChatPanelSize {
  const width =
    typeof size?.width === "number" && Number.isFinite(size.width)
      ? Math.round(Math.min(CHAT_MAX_WIDTH, Math.max(CHAT_MIN_WIDTH, size.width)))
      : CHAT_FLOAT_DEFAULT.width;
  const height =
    typeof size?.height === "number" && Number.isFinite(size.height)
      ? Math.round(Math.min(CHAT_MAX_HEIGHT, Math.max(CHAT_MIN_HEIGHT, size.height)))
      : CHAT_FLOAT_DEFAULT.height;
  return { width, height };
}

function readTerms(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function isInspectorTab(value: unknown): value is InspectorTab {
  return value === "read" || value === "details" || value === "findings";
}

function readBackStack(value: unknown): BackEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: BackEntry[] = [];
  for (const item of value.slice(-MAX_BACK_STACK)) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.nodeId !== "string" || typeof raw.label !== "string") continue;
    if (raw.path !== null && typeof raw.path !== "string") continue;
    if (raw.line !== null && typeof raw.line !== "number") continue;
    if (!isInspectorTab(raw.tab)) continue;
    entries.push({
      nodeId: raw.nodeId,
      path: raw.path,
      line: raw.line,
      ...(typeof raw.section === "string" && raw.section.length > 0
        ? { section: raw.section }
        : {}),
      ...(raw.source === true ? { source: true } : {}),
      terms: readTerms(raw.terms),
      tab: raw.tab,
      scrollTop:
        typeof raw.scrollTop === "number" && Number.isFinite(raw.scrollTop) ? raw.scrollTop : 0,
      label: raw.label,
      ...(typeof raw.focusHref === "string" && raw.focusHref.length > 0
        ? { focusHref: raw.focusHref }
        : {}),
    });
  }
  return entries;
}

function isAtlasNavState(value: unknown): value is AtlasNavState {
  if (typeof value !== "object" || value === null) return false;
  return "atlasNav" in value && value.atlasNav === true;
}

interface UiState {
  theme: Theme;
  /** Single mutually exclusive map focus mode: Problems, Provider lens, or Chat highlight. */
  mapFocus: MapFocus | null;
  /** Prior non-chat focus temporarily replaced by a Chat highlight, restored when it clears. */
  savedFocusBeforeChat: SavedMapFocus | null;
  /** Bumped only when clearing a Chat highlight restores `savedFocusBeforeChat`. */
  focusRestoreNonce: number;
  /** Active stepped card when stepping through Chat or Problems focus sets. */
  focusStep: FocusStep | null;
  /** Ephemeral hover/focus preview driven by Chat or the Inspector. */
  mapPreview: MapPreview | null;
  /** Skill groups folded to their header on the map, by group ID. */
  foldedGroups: string[];
  panelWidth: number;
  showDismissed: boolean;
  orientationDismissed: boolean;

  /** Temporary width while toggled wide/narrow, kept separate from the owner's saved panelWidth. */
  panelWidthOverride: number | null;
  /** The side panel is easing to a preset or keyboard width. A pointer drag never eases. */
  panelWidthAnimating: boolean;
  selectedId: string | null;
  tab: InspectorTab;
  openFile: OpenFile | null;
  /** Ephemeral finding opened in flow inside the inspector; cleared when navigating away. */
  openFindingId: string | null;
  /** Bumped on each explicit finding open/step so re-locating the same finding scrolls cleanly. */
  openFindingNonce: number;
  /** Recently opened node IDs, persisted across reloads (capped at 5). */
  recentIds: string[];
  /** In-session link trail for returning one step from followed links. */
  backStack: BackEntry[];
  /** Scroll position to restore after stepping back to a previous file. */
  restoreScroll: { top: number; nonce: number } | null;
  hoveredId: string | null;
  /** The map card that holds keyboard focus, or last held it. */
  cardFocusId: string | null;
  paletteOpen: boolean;
  /** Preferences is open, scrolled to `preferencesSection` when a link asked for one. */
  preferencesOpen: boolean;
  preferencesSection: PreferencesSection | null;
  chatOpen: boolean;
  chatMinimized: boolean;
  /** Preferred desktop presentation when viewport and left panel allow docking. */
  chatMode: ChatMode;
  chatDockedWidth: number;
  /** Docked Chat's rail is opening, closing or easing to a set width; pointer drags stay direct. */
  chatWidthAnimating: boolean;
  chatPanelSize: ChatPanelSize;
  /** Floating Chat is easing to a new size; pointer drags and window resizes stay direct. */
  chatSizeAnimating: boolean;
  /** True while the owner is pointer-dragging a Chat resize edge. */
  chatResizing: boolean;
  /** Bumped to bring a set of chat-highlighted nodes into view on the map. */
  chatRevealNodes: { ids: string[]; nonce: number; turnId?: string } | null;
  /** On narrow screens the details panel can take most of the height. */
  panelExpanded: boolean;
  /** Bumped to fold a phone's sheet, also one that short landscape expands by itself. */
  sheetFoldNonce: number;
  /** The audit summary's severity filter and scroll position, kept while details are open. */
  findingFilter: FindingFilter;
  summaryScroll: number;
  /** Last scroll position inside the Inspector, preserved across mobile sheet tab switches. */
  inspectorScroll: { key: string; top: number } | null;
  /** Finding groups expanded during this session, by `${scope}|${group.key}`. */
  openFindingGroups: string[];
  /** Bumped to ask the graph to bring a node into view. */
  reveal: RevealRequest | null;
  /** Bumped to ask the graph to fit everything. */
  fitNonce: number;
  /** Bumped when the side panel finishes changing width. */
  resizeNonce: number;
  /** Where the controls and notices along the map's top edge end, in px from the top of the map. */
  topChromeBottomPx: number;
  /** Open Chat hides every card of its own highlight, on a phone or in a short window. */
  highlightCovered: boolean;

  setTheme: (theme: Theme) => void;
  setProblemsFocus: (enabled: boolean) => void;
  setLensFocus: (provider: ProviderId | null) => void;
  setChatFocus: (
    highlight: { nodeIds: string[]; label: string } | null,
    options?: { reveal?: boolean; restorePrior?: boolean; keepStep?: boolean; turnId?: string },
  ) => void;
  clearMapFocus: (options?: { restorePrior?: boolean; onlyKind?: MapFocus["kind"] }) => void;
  clearSavedFocusBeforeChat: () => void;
  stepFocusNode: (id: string) => void;
  syncFocusStep: (id: string) => void;
  clearFocusStep: () => void;
  setMapPreview: (nodeIds: readonly string[], source: PreviewSource) => void;
  clearMapPreview: (source?: PreviewSource, expectedIds?: readonly string[]) => void;
  toggleGroup: (id: string) => void;
  /** Unfolds a group, so a skill inside it can be shown. */
  unfoldGroup: (id: string) => void;
  setGroupFolded: (id: string, folded: boolean) => void;
  /** `animate` eases to the new width (keyboard steps); a pointer drag follows the pointer exactly. */
  setPanelWidth: (width: number, options?: { animate?: boolean }) => void;
  togglePanelWide: (windowWidth: number) => void;
  panelResized: () => void;
  /** Ends an eased width change, so the map can bring the selection back into view. */
  panelWidthSettled: () => void;
  setShowDismissed: (show: boolean) => void;
  dismissOrientation: () => void;
  select: (
    id: string | null,
    options?: {
      reveal?: boolean;
      revealOrigin?: "user" | "chat";
      revealTurnId?: string;
      tab?: InspectorTab;
      findingId?: string | null;
    },
  ) => void;
  setTab: (tab: InspectorTab) => void;
  setOpenFindingId: (findingId: string | null) => void;
  openFileAt: (
    nodeId: string,
    path: string,
    line?: number | null,
    terms?: readonly string[],
    section?: string | null,
    source?: boolean | null,
    focus?: boolean,
    findingId?: string | null,
  ) => void;
  followLink: (from: BackEntry, to: LinkTarget) => void;
  goBack: () => void;
  clearRestoreScroll: (targetNonce: number) => void;
  setHovered: (id: string | null) => void;
  setCardFocus: (id: string | null) => void;
  setPaletteOpen: (open: boolean) => void;
  openPreferences: (section?: PreferencesSection) => void;
  closePreferences: () => void;
  openChat: () => void;
  minimizeChat: () => void;
  closeChat: () => void;
  setChatMode: (mode: ChatMode) => void;
  setChatDockedWidth: (width: number, options?: { animate?: boolean }) => void;
  toggleChatDockedWide: (maxWidth: number) => void;
  chatRailResized: () => void;
  /** Docked Chat's rail starts to open or close, easing its width. */
  chatRailToggled: () => void;
  chatWidthSettled: () => void;
  setChatPanelSize: (size: ChatPanelSize, options?: { animate?: boolean }) => void;
  /** Eases a size the layout is about to change by itself, as it may when Chat gets its first turn. */
  easeChatSize: () => void;
  chatSizeSettled: () => void;
  setChatResizing: (resizing: boolean) => void;
  setPanelExpanded: (expanded: boolean) => void;
  foldSheet: () => void;
  setFindingFilter: (filter: FindingFilter) => void;
  setSummaryScroll: (top: number) => void;
  setInspectorScroll: (key: string, top: number) => void;
  clearInspectorScroll: () => void;
  toggleFindingGroup: (id: string) => void;
  /** Ensures a finding group is expanded (idempotent), e.g. when locating a finding inside it. */
  openFindingGroup: (id: string) => void;
  requestFit: () => void;
  setTopChromeBottom: (px: number) => void;
  setHighlightCovered: (covered: boolean) => void;
}

const MAX_BACK_STACK = 30;

/**
 * Flips every colour in one frame. Elements with their own colour transitions would otherwise
 * change at different rates and pass through unreadable pairs, such as black text on a dark card.
 * A theme change made after load crossfades the whole page as one picture, where the browser can.
 */
function isLight(theme: Theme): boolean {
  return (
    theme === "light" ||
    (theme === "system" && window.matchMedia("(prefers-color-scheme: light)").matches)
  );
}

/** The newest theme asked for. A crossfade still waiting to swap applies this, never its own. */
let latestTheme: Theme = "system";

function applyTheme(theme: Theme, crossfade: boolean): void {
  latestTheme = theme;
  const root = document.documentElement;
  // `theme-init.js` has already coloured the page by the first call.
  if (root.classList.contains("light") === isLight(theme)) return;
  const swap = () => {
    const light = isLight(latestTheme);
    root.classList.add("theme-switching");
    root.classList.toggle("light", light);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute("content", light ? "#ffffff" : "#000000");
    // Commit the new colours while transitions are off, so turning them back on starts none.
    void root.offsetWidth;
    requestAnimationFrame(() => root.classList.remove("theme-switching"));
  };
  if (crossfade && !prefersReducedMotion() && typeof document.startViewTransition === "function") {
    document.startViewTransition(swap);
  } else {
    swap();
  }
}

let widthSettleTimer = 0;
let chatWidthSettleTimer = 0;
let chatSizeSettleTimer = 0;

/**
 * The state for a width change that eases, and the timer that ends it should `transitionend`
 * never come (an unchanged width). With reduced motion it ends at once.
 */
function easedWidthChange(resizeNonce: number, settle: () => void): Partial<UiState> {
  window.clearTimeout(widthSettleTimer);
  if (motionMs(DUR_MID) === 0) return { panelWidthAnimating: false, resizeNonce: resizeNonce + 1 };
  widthSettleTimer = window.setTimeout(settle, DUR_MID + DUR_FAST);
  return { panelWidthAnimating: true };
}

function easedChatWidthChange(resizeNonce: number, settle: () => void): Partial<UiState> {
  window.clearTimeout(chatWidthSettleTimer);
  if (motionMs(DUR_MID) === 0) return { chatWidthAnimating: false, resizeNonce: resizeNonce + 1 };
  chatWidthSettleTimer = window.setTimeout(settle, DUR_MID + DUR_FAST);
  return { chatWidthAnimating: true };
}

function easedChatSizeChange(settle: () => void): Partial<UiState> {
  window.clearTimeout(chatSizeSettleTimer);
  if (motionMs(DUR_MID) === 0) return { chatSizeAnimating: false };
  chatSizeSettleTimer = window.setTimeout(settle, DUR_MID + DUR_FAST);
  return { chatSizeAnimating: true };
}

function foldedSheet(state: Pick<UiState, "sheetFoldNonce">): Partial<UiState> {
  if (window.innerWidth >= 768) return {};
  return { panelExpanded: false, sheetFoldNonce: state.sheetFoldNonce + 1 };
}

export function inspectorScrollKey(
  state: Pick<UiState, "selectedId" | "tab" | "openFile">,
): string {
  return `${state.selectedId ?? ""}:${state.tab}:${state.openFile?.path ?? ""}:${state.openFile?.nonce ?? 0}`;
}

export function matchingInspectorScroll(
  state: Pick<UiState, "selectedId" | "tab" | "openFile" | "inspectorScroll">,
): number | null {
  if (!state.selectedId || !state.inspectorScroll) return null;
  return state.inspectorScroll.key === inspectorScrollKey(state) ? state.inspectorScroll.top : null;
}

function urlFor(id: string | null): URL {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set("node", id);
  else url.searchParams.delete("node");
  return url;
}

function writeUrl(
  id: string | null,
  nav?: {
    path?: string | null;
    line?: number | null;
    section?: string | null;
    source?: boolean;
    terms?: readonly string[];
    tab?: InspectorTab;
    depth?: number;
    scrollTop?: number;
    backStack?: readonly BackEntry[];
  },
): void {
  const state: AtlasNavState = {
    atlasNav: true,
    depth: nav?.depth ?? 0,
    nodeId: id,
    path: nav?.path ?? null,
    line: nav?.line ?? null,
    section: nav?.section ?? null,
    ...(nav?.source ? { source: true } : {}),
    terms: nav?.terms ? [...nav.terms] : [],
    tab: nav?.tab ?? "read",
    scrollTop: nav?.scrollTop ?? 0,
    backStack: nav?.backStack ? [...nav.backStack] : [],
  };
  window.history.replaceState(state, "", urlFor(id));
}

let nonce = 0;
let ignoreNextPop = false;

/** The file to open for a place kept in the link trail or the browser's history. */
function openFileOf(place: BackEntry | AtlasNavState): OpenFile | null {
  if (!place.path) return null;
  return {
    path: place.path,
    line: place.line,
    section: place.section ?? null,
    ...(place.source === true ? { source: true } : {}),
    terms: readTerms(place.terms),
    nonce: (nonce += 1),
  };
}

export function consumeIgnoredPop(): boolean {
  if (!ignoreNextPop) return false;
  ignoreNextPop = false;
  return true;
}

/** The element that had focus when search opened, to return to if search is cancelled. */
let paletteOrigin: HTMLElement | null = null;

export function paletteOriginElement(): HTMLElement | null {
  return paletteOrigin?.isConnected ? paletteOrigin : null;
}

let preferencesOrigin: HTMLElement | null = null;

/** What had focus when Preferences opened, while it is still on the page. */
export function preferencesOriginElement(): HTMLElement | null {
  return preferencesOrigin?.isConnected ? preferencesOrigin : null;
}

/** Href of the link that triggered the navigation we just stepped back from. */
let restoredFocusHref: string | null = null;

export function consumeRestoredFocusHref(): string | null {
  const next = restoredFocusHref;
  restoredFocusHref = null;
  return next;
}

const INITIAL_SELECTED = new URLSearchParams(window.location.search).get("node");

export const useUi = create<UiState>()(
  persist(
    (set, get) => ({
      theme: "system",
      mapFocus: null,
      savedFocusBeforeChat: null,
      focusRestoreNonce: 0,
      focusStep: null,
      mapPreview: null,
      foldedGroups: [],
      panelWidth: PANEL_DEFAULT,
      showDismissed: false,
      orientationDismissed: false,

      panelWidthOverride: null,
      panelWidthAnimating: false,
      selectedId: INITIAL_SELECTED,
      tab: "read",
      openFile: null,
      openFindingId: null,
      openFindingNonce: 0,
      recentIds: INITIAL_SELECTED ? [INITIAL_SELECTED] : [],
      backStack: [],
      restoreScroll: null,
      hoveredId: null,
      cardFocusId: null,
      paletteOpen: false,
      preferencesOpen: false,
      preferencesSection: null,
      chatOpen: false,
      chatMinimized: false,
      chatMode: "docked",
      chatDockedWidth: CHAT_DOCK_DEFAULT_WIDTH,
      chatWidthAnimating: false,
      chatPanelSize: CHAT_FLOAT_DEFAULT,
      chatSizeAnimating: false,
      chatResizing: false,
      chatRevealNodes: null,
      panelExpanded: false,
      sheetFoldNonce: 0,
      findingFilter: "all",
      summaryScroll: 0,
      inspectorScroll: null,
      openFindingGroups: [],
      reveal: null,
      fitNonce: 0,
      resizeNonce: 0,
      topChromeBottomPx: 52,
      highlightCovered: false,

      setTheme: (theme) => {
        applyTheme(theme, true);
        set({ theme });
      },
      setProblemsFocus: (enabled) =>
        set((state) => {
          if (enabled) {
            return {
              mapFocus: { kind: "problems" },
              savedFocusBeforeChat: null,
              focusStep: null,
              mapPreview: null,
            };
          }
          if (state.mapFocus?.kind !== "problems") {
            return state.mapPreview ? { mapPreview: null } : state;
          }
          return {
            mapFocus: null,
            savedFocusBeforeChat: null,
            focusStep: null,
            mapPreview: null,
          };
        }),
      setLensFocus: (provider) =>
        set({
          mapFocus: provider !== null ? { kind: "lens", provider } : null,
          savedFocusBeforeChat: null,
          focusStep: null,
          mapPreview: null,
        }),
      setChatFocus: (highlight, options) => {
        const unique = highlight ? [...new Set(highlight.nodeIds)] : [];
        if (!highlight || unique.length === 0) {
          get().clearMapFocus({
            restorePrior: options?.restorePrior ?? true,
            onlyKind: "chat",
          });
          return;
        }
        set((state) => {
          const saved =
            state.mapFocus !== null && state.mapFocus.kind !== "chat"
              ? state.mapFocus
              : state.savedFocusBeforeChat;
          const keepStep =
            options?.keepStep === true &&
            state.mapFocus?.kind === "chat" &&
            state.focusStep !== null &&
            unique.includes(state.focusStep.id);
          return {
            mapFocus: { kind: "chat", nodeIds: unique, label: highlight.label },
            savedFocusBeforeChat: saved,
            focusStep: keepStep ? state.focusStep : null,
            mapPreview: null,
            chatRevealNodes: options?.reveal
              ? {
                  ids: unique,
                  nonce: (nonce += 1),
                  ...(options.turnId ? { turnId: options.turnId } : {}),
                }
              : state.chatRevealNodes,
          };
        });
      },
      clearMapFocus: (options) =>
        set((state) => {
          if (options?.onlyKind && state.mapFocus?.kind !== options.onlyKind) {
            return state.mapPreview ? { mapPreview: null } : state;
          }
          if (
            state.mapFocus?.kind === "chat" &&
            options?.restorePrior !== false &&
            state.savedFocusBeforeChat !== null
          ) {
            return {
              mapFocus: state.savedFocusBeforeChat,
              savedFocusBeforeChat: null,
              focusRestoreNonce: state.focusRestoreNonce + 1,
              focusStep: null,
              mapPreview: null,
            };
          }
          return {
            mapFocus: null,
            savedFocusBeforeChat: null,
            focusStep: null,
            mapPreview: null,
          };
        }),
      clearSavedFocusBeforeChat: () =>
        set((state) => (state.savedFocusBeforeChat ? { savedFocusBeforeChat: null } : state)),
      stepFocusNode: (id) => set({ focusStep: { id, nonce: (nonce += 1) } }),
      syncFocusStep: (id) =>
        set((state) =>
          state.focusStep && state.focusStep.id !== id
            ? { focusStep: { id, nonce: state.focusStep.nonce } }
            : state,
        ),
      clearFocusStep: () => set((state) => (state.focusStep ? { focusStep: null } : state)),
      setMapPreview: (nodeIds, source) => {
        const unique = [...new Set(nodeIds)];
        if (unique.length === 0) {
          set((state) => (state.mapPreview?.source === source ? { mapPreview: null } : state));
          return;
        }
        set((state) => {
          if (
            state.hoveredId === null &&
            state.mapPreview?.source === source &&
            sameIds(state.mapPreview.nodeIds, unique)
          ) {
            return state;
          }
          return { mapPreview: { nodeIds: unique, source }, hoveredId: null };
        });
      },
      clearMapPreview: (source, expectedIds) =>
        set((state) => {
          const current = state.mapPreview;
          if (current === null) return state;
          if (source !== undefined && current.source !== source) return state;
          if (expectedIds !== undefined) {
            const unique = [...new Set(expectedIds)];
            if (!sameIds(current.nodeIds, unique)) return state;
          }
          return { mapPreview: null };
        }),
      toggleGroup: (id) =>
        set((state) => ({
          foldedGroups: state.foldedGroups.includes(id)
            ? state.foldedGroups.filter((other) => other !== id)
            : [...state.foldedGroups, id],
        })),
      unfoldGroup: (id) =>
        set((state) =>
          state.foldedGroups.includes(id)
            ? { foldedGroups: state.foldedGroups.filter((other) => other !== id) }
            : state,
        ),
      setGroupFolded: (id, folded) =>
        set((state) => {
          const isFolded = state.foldedGroups.includes(id);
          if (folded === isFolded) return state;
          return {
            foldedGroups: folded
              ? [...state.foldedGroups, id]
              : state.foldedGroups.filter((other) => other !== id),
          };
        }),
      setPanelWidth: (width, options) =>
        set((state) => {
          const next = {
            panelWidth: Math.round(Math.min(PANEL_MAX, Math.max(PANEL_MIN, width))),
            panelWidthOverride: null,
          };
          if (options?.animate) {
            return { ...next, ...easedWidthChange(state.resizeNonce, get().panelWidthSettled) };
          }
          window.clearTimeout(widthSettleTimer);
          return { ...next, panelWidthAnimating: false };
        }),
      togglePanelWide: (windowWidth) =>
        set((state) => {
          const max = widestPanel(windowWidth);
          const wideTarget = widePanelTarget(windowWidth);
          const effective = state.panelWidthOverride ?? state.panelWidth;
          const currentlyWide = isPanelWide(effective, windowWidth);
          if (state.panelWidthOverride !== null) {
            const savedClamped = Math.min(state.panelWidth, max);
            if (currentlyWide && isPanelWide(savedClamped, windowWidth)) {
              return {
                panelWidthOverride: Math.round(
                  Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.min(PANEL_DEFAULT, max))),
                ),
                ...easedWidthChange(state.resizeNonce, get().panelWidthSettled),
              };
            }
            return {
              panelWidthOverride: null,
              ...easedWidthChange(state.resizeNonce, get().panelWidthSettled),
            };
          }
          const next = currentlyWide ? Math.min(PANEL_DEFAULT, max) : wideTarget;
          return {
            panelWidthOverride: Math.round(Math.min(PANEL_MAX, Math.max(PANEL_MIN, next))),
            ...easedWidthChange(state.resizeNonce, get().panelWidthSettled),
          };
        }),
      panelResized: () => set((state) => ({ resizeNonce: state.resizeNonce + 1 })),
      panelWidthSettled: () => {
        window.clearTimeout(widthSettleTimer);
        set((state) =>
          state.panelWidthAnimating
            ? { panelWidthAnimating: false, resizeNonce: state.resizeNonce + 1 }
            : state,
        );
      },
      setShowDismissed: (showDismissed) => set({ showDismissed }),
      dismissOrientation: () => set({ orientationDismissed: true }),
      select: (id, options) => {
        restoredFocusHref = null;
        const prev = get();
        const same = id === prev.selectedId;
        const nextTab = options?.tab ?? (same ? prev.tab : "read");
        const nextOpenFile = same ? prev.openFile : null;
        const nextBackStack = same ? prev.backStack : [];
        writeUrl(id, {
          path: nextOpenFile?.path ?? null,
          line: nextOpenFile?.line ?? null,
          section: nextOpenFile?.section ?? null,
          terms: nextOpenFile?.terms ?? [],
          tab: nextTab,
          depth: nextBackStack.length,
          backStack: nextBackStack,
        });
        set({
          selectedId: id,
          tab: nextTab,
          openFile: nextOpenFile,
          openFindingId: options?.findingId ?? null,
          ...(options?.findingId ? { openFindingNonce: (nonce += 1) } : {}),
          recentIds: pushRecent(prev.recentIds, id),
          backStack: nextBackStack,
          restoreScroll: null,
          ...(!same || nextTab !== prev.tab ? { inspectorScroll: null } : {}),
          ...(prev.mapPreview?.source === "inspector" ? { mapPreview: null } : {}),
          reveal:
            id && options?.reveal
              ? {
                  id,
                  nonce: (nonce += 1),
                  origin: options.revealOrigin ?? "user",
                  ...(options.revealTurnId ? { turnId: options.revealTurnId } : {}),
                }
              : prev.reveal,
        });
      },
      setTab: (tab) =>
        set((state) => ({
          tab,
          restoreScroll: null,
          ...(tab !== state.tab ? { inspectorScroll: null, openFindingId: null } : {}),
          ...(state.mapPreview?.source === "inspector" ? { mapPreview: null } : {}),
        })),
      setOpenFindingId: (openFindingId) =>
        set((state) => ({
          openFindingId,
          ...(openFindingId !== null ? { openFindingNonce: (nonce += 1) } : {}),
          ...(openFindingId === null && state.openFindingId === null ? state : {}),
        })),
      openFileAt: (
        nodeId,
        path,
        line = null,
        terms = [],
        section = null,
        source = null,
        focus = true,
        findingId = null,
      ) => {
        restoredFocusHref = null;
        const prev = get();
        const nextTerms = [...terms];
        const nextBackStack = nodeId === prev.selectedId ? prev.backStack : [];
        writeUrl(nodeId, {
          path,
          line,
          section,
          terms: nextTerms,
          tab: "read",
          depth: nextBackStack.length,
          backStack: nextBackStack,
        });
        set({
          selectedId: nodeId,
          tab: "read",
          openFile: {
            path,
            line,
            section,
            ...(source !== null ? { source } : {}),
            ...(focus ? {} : { focus: false }),
            terms: nextTerms,
            nonce: (nonce += 1),
          },
          openFindingId: findingId,
          ...(findingId ? { openFindingNonce: (nonce += 1) } : {}),
          recentIds: pushRecent(prev.recentIds, nodeId),
          backStack: nextBackStack,
          restoreScroll: null,
          inspectorScroll: null,
          ...(prev.mapPreview?.source === "inspector" ? { mapPreview: null } : {}),
        });
      },
      followLink: (from, to) => {
        restoredFocusHref = null;
        const state = get();
        const nextStack = [...state.backStack, from].slice(-MAX_BACK_STACK);
        const depth = nextStack.length;
        const fromState: AtlasNavState = {
          atlasNav: true,
          depth: depth - 1,
          nodeId: from.nodeId,
          path: from.path,
          line: from.line,
          section: from.section ?? null,
          ...(from.source ? { source: true } : {}),
          terms: [...from.terms],
          tab: from.tab,
          scrollTop: from.scrollTop,
          backStack: [...state.backStack],
        };
        const toTab = to.tab ?? "read";
        const toTerms = to.terms ? [...to.terms] : [];
        const toState: AtlasNavState = {
          atlasNav: true,
          depth,
          nodeId: to.nodeId,
          path: to.path,
          line: to.line ?? null,
          section: to.section ?? null,
          ...(to.source ? { source: true } : {}),
          terms: toTerms,
          tab: toTab,
          scrollTop: 0,
          backStack: nextStack,
        };
        window.history.replaceState(fromState, "", urlFor(from.nodeId));
        window.history.pushState(toState, "", urlFor(to.nodeId));
        set({
          selectedId: to.nodeId,
          tab: toTab,
          openFile: to.path
            ? {
                path: to.path,
                line: to.line ?? null,
                section: to.section ?? null,
                ...(to.source !== undefined && to.source !== null ? { source: to.source } : {}),
                ...(to.focus === false ? { focus: false } : {}),
                terms: toTerms,
                nonce: (nonce += 1),
              }
            : null,
          backStack: nextStack,
          openFindingId: null,
          recentIds: pushRecent(state.recentIds, to.nodeId),
          restoreScroll: null,
          inspectorScroll: null,
          ...(state.mapPreview?.source === "inspector" ? { mapPreview: null } : {}),
          reveal:
            to.reveal && to.nodeId !== state.selectedId
              ? {
                  id: to.nodeId,
                  nonce: (nonce += 1),
                  origin: to.revealOrigin ?? "user",
                  ...(to.revealTurnId ? { turnId: to.revealTurnId } : {}),
                }
              : state.reveal,
        });
      },
      goBack: () => {
        const state = get();
        const entry = state.backStack.at(-1);
        if (!entry) return;
        restoredFocusHref = entry.focusHref ?? null;
        const nextStack = state.backStack.slice(0, -1);
        const historyState: unknown = window.history.state;
        const syncHistory =
          isAtlasNavState(historyState) && historyState.depth === state.backStack.length;
        set({
          selectedId: entry.nodeId,
          tab: entry.tab,
          openFile: openFileOf(entry),
          openFindingId: null,
          recentIds: pushRecent(state.recentIds, entry.nodeId),
          backStack: nextStack,
          restoreScroll:
            entry.line === null && !entry.section
              ? { top: entry.scrollTop, nonce: (nonce += 1) }
              : null,
          inspectorScroll: null,
          ...(state.mapPreview?.source === "inspector" ? { mapPreview: null } : {}),
          reveal:
            entry.nodeId !== state.selectedId
              ? { id: entry.nodeId, nonce: (nonce += 1), origin: "user" }
              : state.reveal,
        });
        if (syncHistory) {
          ignoreNextPop = true;
          window.history.back();
        } else {
          writeUrl(entry.nodeId, {
            path: entry.path,
            line: entry.line,
            section: entry.section ?? null,
            ...(entry.source ? { source: true } : {}),
            terms: entry.terms,
            tab: entry.tab,
            depth: nextStack.length,
            scrollTop: entry.scrollTop,
            backStack: nextStack,
          });
        }
      },
      clearRestoreScroll: (targetNonce) =>
        set((state) =>
          state.restoreScroll?.nonce === targetNonce ? { restoreScroll: null } : state,
        ),
      setHovered: (hoveredId) => set({ hoveredId }),
      setCardFocus: (cardFocusId) => set({ cardFocusId }),
      setPaletteOpen: (paletteOpen) => {
        if (paletteOpen && document.activeElement instanceof HTMLElement) {
          paletteOrigin = document.activeElement;
        }
        set((state) => ({
          paletteOpen,
          ...(paletteOpen && state.mapPreview !== null ? { mapPreview: null } : {}),
        }));
      },
      openPreferences: (section) => {
        if (document.activeElement instanceof HTMLElement) {
          preferencesOrigin = document.activeElement;
        }
        set({ preferencesOpen: true, preferencesSection: section ?? null, paletteOpen: false });
      },
      closePreferences: () => set({ preferencesOpen: false, preferencesSection: null }),
      openChat: () => {
        const state = get();
        const aside = window.innerWidth < 768 ? document.querySelector<HTMLElement>("aside") : null;
        set({
          chatOpen: true,
          chatMinimized: false,
          ...(aside && state.selectedId
            ? { inspectorScroll: { key: inspectorScrollKey(state), top: aside.scrollTop } }
            : {}),
          ...(aside && !state.selectedId ? { summaryScroll: aside.scrollTop } : {}),
        });
      },
      minimizeChat: () =>
        set((state) =>
          state.chatOpen
            ? {
                chatMinimized: true,
                ...(state.mapPreview?.source === "chat" ? { mapPreview: null } : {}),
              }
            : state,
        ),
      closeChat: () => {
        window.clearTimeout(chatWidthSettleTimer);
        window.clearTimeout(chatSizeSettleTimer);
        set((state) => ({
          chatOpen: false,
          chatMinimized: false,
          chatWidthAnimating: false,
          chatSizeAnimating: false,
          chatResizing: false,
          ...(state.mapPreview?.source === "chat" ? { mapPreview: null } : {}),
        }));
      },
      setChatMode: (chatMode) => {
        window.clearTimeout(chatWidthSettleTimer);
        window.clearTimeout(chatSizeSettleTimer);
        set({
          chatMode,
          chatWidthAnimating: false,
          chatSizeAnimating: false,
          chatResizing: false,
        });
      },
      setChatDockedWidth: (width, options) =>
        set((state) => {
          const next = { chatDockedWidth: clampDockedWidth(width) };
          if (options?.animate) {
            return {
              ...next,
              ...easedChatWidthChange(state.resizeNonce, get().chatWidthSettled),
            };
          }
          window.clearTimeout(chatWidthSettleTimer);
          return { ...next, chatWidthAnimating: false };
        }),
      toggleChatDockedWide: (maxWidth) =>
        set((state) => {
          const maxW = Math.min(CHAT_MAX_WIDTH, Math.max(CHAT_MIN_WIDTH, Math.round(maxWidth)));
          const width = Math.min(state.chatDockedWidth, maxW);
          const wideTarget = Math.min(CHAT_DOCK_WIDE_WIDTH, maxW);
          const compactTarget = Math.min(CHAT_DOCK_DEFAULT_WIDTH, maxW);
          const next =
            wideTarget - compactTarget >= 32
              ? width >= wideTarget - 4
                ? compactTarget
                : wideTarget
              : width >= maxW - 4
                ? CHAT_MIN_WIDTH
                : maxW;
          return {
            chatDockedWidth: clampDockedWidth(next),
            ...easedChatWidthChange(state.resizeNonce, get().chatWidthSettled),
          };
        }),
      chatRailResized: () => set((state) => ({ resizeNonce: state.resizeNonce + 1 })),
      chatRailToggled: () =>
        set((state) => easedChatWidthChange(state.resizeNonce, get().chatWidthSettled)),
      chatWidthSettled: () => {
        window.clearTimeout(chatWidthSettleTimer);
        set((state) =>
          state.chatWidthAnimating
            ? { chatWidthAnimating: false, resizeNonce: state.resizeNonce + 1 }
            : state,
        );
      },
      setChatPanelSize: (size, options) => {
        const clamped = clampChatSize(size);
        if (options?.animate) {
          set({
            chatPanelSize: clamped,
            ...easedChatSizeChange(get().chatSizeSettled),
          });
          return;
        }
        window.clearTimeout(chatSizeSettleTimer);
        set({ chatPanelSize: clamped, chatSizeAnimating: false });
      },
      easeChatSize: () => set(easedChatSizeChange(get().chatSizeSettled)),
      chatSizeSettled: () => {
        window.clearTimeout(chatSizeSettleTimer);
        set((state) => (state.chatSizeAnimating ? { chatSizeAnimating: false } : state));
      },
      setChatResizing: (chatResizing) => set({ chatResizing }),
      setPanelExpanded: (panelExpanded) => set({ panelExpanded }),
      foldSheet: () => set(foldedSheet),
      setFindingFilter: (findingFilter) => set({ findingFilter, summaryScroll: 0 }),
      setSummaryScroll: (summaryScroll) => set({ summaryScroll }),
      setInspectorScroll: (key, top) =>
        set((state) =>
          state.inspectorScroll?.key === key && state.inspectorScroll.top === top
            ? state
            : { inspectorScroll: { key, top } },
        ),
      clearInspectorScroll: () =>
        set((state) => (state.inspectorScroll ? { inspectorScroll: null } : state)),
      toggleFindingGroup: (id) =>
        set((state) => ({
          openFindingGroups: state.openFindingGroups.includes(id)
            ? state.openFindingGroups.filter((other) => other !== id)
            : [...state.openFindingGroups, id],
        })),
      openFindingGroup: (id) =>
        set((state) =>
          state.openFindingGroups.includes(id)
            ? state
            : { openFindingGroups: [...state.openFindingGroups, id] },
        ),
      requestFit: () => set((state) => ({ fitNonce: state.fitNonce + 1, ...foldedSheet(state) })),
      setTopChromeBottom: (topChromeBottomPx) => {
        if (get().topChromeBottomPx !== topChromeBottomPx) set({ topChromeBottomPx });
      },
      setHighlightCovered: (highlightCovered) => set({ highlightCovered }),
    }),
    {
      name: "skill-atlas-ui",
      version: 1,
      partialize: (state): PersistedUi => ({
        theme: state.theme,
        // Never let a temporary Chat highlight overwrite the owner's persisted provider lens on reload.
        lens:
          state.savedFocusBeforeChat?.kind === "lens"
            ? state.savedFocusBeforeChat.provider
            : state.mapFocus?.kind === "lens"
              ? state.mapFocus.provider
              : null,
        foldedGroups: state.foldedGroups,
        recentIds: state.recentIds.slice(0, MAX_RECENT),
        panelWidth: state.panelWidth,
        showDismissed: state.showDismissed,
        orientationDismissed: state.orientationDismissed,
        chatMode: state.chatMode,
        chatDockedWidth: state.chatDockedWidth,
        chatPanelSize: state.chatPanelSize,
      }),
      migrate: (persisted, version): PersistedUi => {
        const raw =
          typeof persisted === "object" && persisted !== null
            ? (persisted as Record<string, unknown>)
            : {};
        const lens =
          typeof raw.lens === "string" && VALID_PROVIDERS.has(raw.lens)
            ? (raw.lens as ProviderId)
            : null;
        const foldedGroups = Array.isArray(raw.foldedGroups)
          ? raw.foldedGroups.filter((id): id is string => typeof id === "string")
          : [];
        const recentIds = Array.isArray(raw.recentIds)
          ? [
              ...new Set(
                raw.recentIds.filter((id): id is string => typeof id === "string" && id.length > 0),
              ),
            ].slice(0, MAX_RECENT)
          : [];
        const panelWidth =
          typeof raw.panelWidth === "number" && Number.isFinite(raw.panelWidth)
            ? Math.round(Math.min(PANEL_MAX, Math.max(PANEL_MIN, raw.panelWidth)))
            : PANEL_DEFAULT;
        const chatDockedWidth =
          typeof raw.chatDockedWidth === "number" && Number.isFinite(raw.chatDockedWidth)
            ? clampDockedWidth(raw.chatDockedWidth)
            : CHAT_DOCK_DEFAULT_WIDTH;
        const chatPanelSize =
          typeof raw.chatPanelSize === "object" && raw.chatPanelSize !== null
            ? clampChatSize(raw.chatPanelSize as Partial<ChatPanelSize>)
            : CHAT_FLOAT_DEFAULT;
        return {
          theme:
            version === 0 || version === 1 ? (isTheme(raw.theme) ? raw.theme : "system") : "system",
          lens,
          foldedGroups,
          recentIds,
          panelWidth,
          showDismissed: raw.showDismissed === true,
          orientationDismissed: raw.orientationDismissed === true,
          chatMode:
            raw.chatMode === "docked" || raw.chatMode === "floating" ? raw.chatMode : "docked",
          chatDockedWidth,
          chatPanelSize,
        };
      },
      // Keep only the fields this version uses so persisted preferences survive without stale keys.
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<PersistedUi>;
        const savedLens =
          typeof saved.lens === "string" && VALID_PROVIDERS.has(saved.lens) ? saved.lens : null;
        const savedRecent = Array.isArray(saved.recentIds)
          ? [
              ...new Set(
                saved.recentIds.filter(
                  (id): id is string => typeof id === "string" && id.length > 0,
                ),
              ),
            ].slice(0, MAX_RECENT)
          : null;
        return {
          ...current,
          ...(isTheme(saved.theme) ? { theme: saved.theme } : {}),
          ...(savedLens !== null ? { mapFocus: { kind: "lens", provider: savedLens } } : {}),
          ...(Array.isArray(saved.foldedGroups)
            ? { foldedGroups: saved.foldedGroups.filter((id) => typeof id === "string") }
            : {}),
          ...(savedRecent !== null ? { recentIds: pushRecent(savedRecent, INITIAL_SELECTED) } : {}),
          ...(typeof saved.panelWidth === "number" && Number.isFinite(saved.panelWidth)
            ? { panelWidth: saved.panelWidth }
            : {}),
          ...(typeof saved.showDismissed === "boolean"
            ? { showDismissed: saved.showDismissed }
            : {}),
          ...(typeof saved.orientationDismissed === "boolean"
            ? { orientationDismissed: saved.orientationDismissed }
            : {}),
          ...(saved.chatMode === "docked" || saved.chatMode === "floating"
            ? { chatMode: saved.chatMode }
            : {}),
          ...(typeof saved.chatDockedWidth === "number" && Number.isFinite(saved.chatDockedWidth)
            ? { chatDockedWidth: clampDockedWidth(saved.chatDockedWidth) }
            : {}),
          ...(saved.chatPanelSize !== undefined
            ? { chatPanelSize: clampChatSize(saved.chatPanelSize) }
            : {}),
        };
      },
      onRehydrateStorage: () => (state) => {
        applyTheme(state?.theme ?? "system", false);
      },
    },
  ),
);

/** Applies a browser Back/Forward popstate entry so the panel stays in step with the address bar. */
export function handleBrowserPop(historyState: unknown, index: AtlasIndex | null): void {
  const state = useUi.getState();
  if (!isAtlasNavState(historyState)) {
    const urlNode = new URLSearchParams(window.location.search).get("node");
    if (urlNode !== null && index && !index.nodes.has(urlNode)) return;
    useUi.setState({
      selectedId: urlNode,
      tab: "read",
      openFile: null,
      openFindingId: null,
      recentIds: pushRecent(state.recentIds, urlNode),
      backStack: [],
      restoreScroll: null,
      inspectorScroll: null,
      reveal:
        urlNode && urlNode !== state.selectedId
          ? { id: urlNode, nonce: (nonce += 1), origin: "user" }
          : state.reveal,
    });
    return;
  }
  if (historyState.nodeId === null) {
    useUi.setState({
      selectedId: null,
      tab: "read",
      openFile: null,
      openFindingId: null,
      backStack: [],
      restoreScroll: null,
      inspectorScroll: null,
    });
    return;
  }
  if (index && !index.nodes.has(historyState.nodeId)) return;
  const targetDepth = historyState.depth;
  if (targetDepth < state.backStack.length) {
    const entry = state.backStack[targetDepth];
    if (entry) {
      restoredFocusHref = entry.focusHref ?? null;
      useUi.setState({
        selectedId: entry.nodeId,
        tab: entry.tab,
        openFile: openFileOf(entry),
        openFindingId: null,
        recentIds: pushRecent(state.recentIds, entry.nodeId),
        backStack: state.backStack.slice(0, targetDepth),
        restoreScroll:
          entry.line === null && !entry.section
            ? { top: entry.scrollTop, nonce: (nonce += 1) }
            : null,
        inspectorScroll: null,
        reveal:
          entry.nodeId !== state.selectedId
            ? { id: entry.nodeId, nonce: (nonce += 1), origin: "user" }
            : state.reveal,
      });
      return;
    }
  }
  const restoredStack = readBackStack(historyState.backStack).filter(
    (entry) => !index || index.nodes.has(entry.nodeId),
  );
  useUi.setState({
    selectedId: historyState.nodeId,
    tab: historyState.tab,
    openFile: openFileOf(historyState),
    openFindingId: null,
    recentIds: pushRecent(state.recentIds, historyState.nodeId),
    backStack: restoredStack,
    restoreScroll:
      historyState.line === null && !historyState.section && historyState.scrollTop > 0
        ? { top: historyState.scrollTop, nonce: (nonce += 1) }
        : null,
    inspectorScroll: null,
    reveal:
      historyState.nodeId !== state.selectedId
        ? { id: historyState.nodeId, nonce: (nonce += 1), origin: "user" }
        : state.reveal,
  });
}

window
  .matchMedia("(prefers-color-scheme: light)")
  .addEventListener("change", () => applyTheme(useUi.getState().theme, true));
