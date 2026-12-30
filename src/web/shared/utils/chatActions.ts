import { hasFiles, type ChatAction, type ChatUiState } from "../../../shared/atlas.ts";
import { useUi } from "../state/ui.ts";
import { notify } from "../ui/Toasts.tsx";
import type { AtlasIndex } from "./atlasIndex.ts";
import { DESKTOP_TITLEBAR_HEIGHT_PX } from "./desktop.ts";
import { defaultFile } from "./files.ts";
import { cardSelector, focusFirstSoon, groupSelector } from "./focus.ts";
import { navigateWithBack } from "./navigation.ts";

/** Captures the owner's current read-only UI state to pass alongside a chat turn. */
export function snapshotUiState(index: AtlasIndex): ChatUiState {
  const ui = useUi.getState();
  const selected = ui.selectedId ? index.nodes.get(ui.selectedId) : undefined;
  // The reader opens a card on its default file, which no `openFile` names.
  const shownFile = ui.tab === "read" && selected ? defaultFile(selected) : null;
  return {
    selectedId: ui.selectedId,
    tab: ui.tab,
    openFile: ui.openFile
      ? {
          path: ui.openFile.path,
          line: ui.openFile.line,
          ...(ui.openFile.section ? { section: ui.openFile.section } : {}),
        }
      : shownFile
        ? { path: shownFile.path, line: null }
        : null,
    lens: ui.mapFocus?.kind === "lens" ? ui.mapFocus.provider : null,
    highlight: ui.mapFocus?.kind === "problems" ? "problems" : "all",
    highlightedNodeIds: ui.mapFocus?.kind === "chat" ? ui.mapFocus.nodeIds : [],
    findingFilter: ui.findingFilter,
    foldedGroups: ui.foldedGroups,
  };
}

const MAP_FOCUS_FALLBACK = [
  "[data-chat-pill] button",
  '[data-sheet-tab="panel"]',
  '[data-card-main][tabindex="0"], [data-group-toggle][tabindex="0"]',
] as const;

function yieldMobileChatIfNeeded(dismissChat?: () => void): boolean {
  const ui = useUi.getState();
  if (window.innerWidth < 768 && ui.chatOpen && !ui.chatMinimized) {
    if (dismissChat) dismissChat();
    else ui.minimizeChat();
    return true;
  }
  return false;
}

/** Dismisses Chat whenever it covers the map (mobile sheet or short desktop < 480 px). */
function yieldChatForMapIfNeeded(dismissChat?: () => void): boolean {
  const ui = useUi.getState();
  let minimized = false;
  if (
    (window.innerWidth < 768 || window.innerHeight - DESKTOP_TITLEBAR_HEIGHT_PX < 480) &&
    ui.chatOpen &&
    !ui.chatMinimized
  ) {
    if (dismissChat) dismissChat();
    else ui.minimizeChat();
    minimized = true;
  }
  ui.foldSheet();
  return minimized;
}

/** Runs one server-validated read-only chat UI action against the app's view state. */
export function executeChatAction(
  action: ChatAction,
  index: AtlasIndex,
  options?: {
    source?: "live" | "user";
    turnId?: string;
    /** Stays on the stepped card when the highlight still holds it. */
    keepStep?: boolean;
    dismissChat?: () => void;
  },
): boolean {
  const ui = useUi.getState();
  const isLive = options?.source === "live";
  const turnId = isLive ? options?.turnId : undefined;
  const dismissChat = options?.dismissChat;
  switch (action.type) {
    case "select_node": {
      return navigateWithBack(index, {
        nodeId: action.nodeId,
        ...(action.tab ? { tab: action.tab } : {}),
        reveal: true,
        revealOrigin: isLive ? "chat" : "user",
        ...(turnId ? { revealTurnId: turnId } : {}),
        focus: !isLive,
        yieldMobileChat: !isLive,
        ...(dismissChat ? { dismissChat } : {}),
      });
    }
    case "open_file": {
      const node = index.nodes.get(action.nodeId);
      if (!node || !hasFiles(node)) {
        notify("That file is no longer in the atlas.");
        return false;
      }
      const file = node.files.find((item) => item.path === action.path);
      if (!file) {
        notify("That file is no longer in the atlas.");
        return false;
      }
      const inside = action.line !== null && file.lines !== null && action.line <= file.lines;
      return navigateWithBack(index, {
        nodeId: node.id,
        path: file.path,
        line: inside ? action.line : null,
        section: action.section ?? null,
        source: action.source ?? null,
        reveal: true,
        revealOrigin: isLive ? "chat" : "user",
        ...(turnId ? { revealTurnId: turnId } : {}),
        focus: !isLive,
        yieldMobileChat: !isLive,
        ...(dismissChat ? { dismissChat } : {}),
      });
    }
    case "open_summary": {
      ui.select(null);
      if (action.severity) ui.setFindingFilter(action.severity);
      if (action.showDismissed !== undefined) ui.setShowDismissed(action.showDismissed);
      if (!isLive) {
        yieldMobileChatIfNeeded(dismissChat);
        focusFirstSoon(["#findings-title", "#summary-title"]);
      }
      return true;
    }
    case "highlight_nodes": {
      const present = action.nodeIds.filter((id) => index.nodes.has(id));
      if (present.length === 0) {
        notify("Those items are no longer in the atlas.");
        return false;
      }
      const didMinimize = !isLive && yieldChatForMapIfNeeded(dismissChat);
      ui.setChatFocus(
        { nodeIds: present, label: action.label },
        { reveal: true, keepStep: options?.keepStep === true, ...(turnId ? { turnId } : {}) },
      );
      if (didMinimize) {
        const first = useUi.getState().focusStep?.id ?? present[0];
        const firstNode = first ? index.nodes.get(first) : undefined;
        const groupId =
          firstNode?.kind === "skill"
            ? firstNode.group
              ? `group:${firstNode.group.name.toLowerCase()}`
              : "group:"
            : null;
        focusFirstSoon([
          first ? cardSelector(first) : null,
          groupId ? groupSelector(groupId) : null,
          "[data-map-focus-bar] button",
          ...MAP_FOCUS_FALLBACK,
        ]);
      }
      return true;
    }
    case "clear_highlight": {
      ui.clearMapFocus({ restorePrior: false });
      if (!isLive && yieldChatForMapIfNeeded(dismissChat)) {
        focusFirstSoon(MAP_FOCUS_FALLBACK);
      }
      return true;
    }
    case "set_highlight": {
      if (action.mode === "problems") ui.setProblemsFocus(true);
      else ui.clearMapFocus({ restorePrior: false });
      if (!isLive && yieldChatForMapIfNeeded(dismissChat)) {
        focusFirstSoon(MAP_FOCUS_FALLBACK);
      }
      return true;
    }
    case "set_lens": {
      if (
        action.provider !== null &&
        !index.atlas.nodes.some(
          (node) => node.kind === "provider" && node.provider === action.provider,
        )
      ) {
        return false;
      }
      ui.setLensFocus(action.provider);
      if (!isLive && yieldChatForMapIfNeeded(dismissChat)) {
        focusFirstSoon(MAP_FOCUS_FALLBACK);
      }
      return true;
    }
    case "set_group_folded": {
      ui.setGroupFolded(action.groupId, action.folded);
      if (!isLive && yieldChatForMapIfNeeded(dismissChat)) {
        focusFirstSoon([groupSelector(action.groupId), ...MAP_FOCUS_FALLBACK]);
      }
      return true;
    }
    case "fit_map": {
      ui.requestFit();
      if (!isLive && yieldChatForMapIfNeeded(dismissChat)) {
        focusFirstSoon(MAP_FOCUS_FALLBACK);
      }
      return true;
    }
    // A config proposal changes no view; the server only stored it for the owner to decide.
    case "propose_config":
      return false;
  }
}
