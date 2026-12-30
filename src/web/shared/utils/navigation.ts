import { hasFiles } from "../../../shared/atlas.ts";
import type { AtlasLink } from "../../../shared/atlasLinks.ts";
import { useUi, type InspectorTab } from "../state/ui.ts";
import { notify } from "../ui/Toasts.tsx";
import type { AtlasIndex } from "./atlasIndex.ts";
import { defaultFile } from "./files.ts";
import {
  cardSelector,
  focusFirstSoon,
  focusInspector,
  INSPECTOR_TARGETS,
  rememberReturnFocus,
} from "./focus.ts";

interface NavigateTarget {
  nodeId: string;
  path?: string | null;
  line?: number | null;
  section?: string | null;
  source?: boolean | null;
  tab?: InspectorTab;
  reveal?: boolean;
  /** Live Chat tool calls pass `"chat"` so they never invalidate Clear view restore. */
  revealOrigin?: "user" | "chat";
  /** Scopes live Chat camera origin adoption to the same assistant turn. */
  revealTurnId?: string;
  /** Moves keyboard focus into the reader; false for live background chat actions. */
  focus?: boolean;
  /** Dismisses an open mobile Chat tab so the user sees what opened in Tab 1. */
  yieldMobileChat?: boolean;
  /** Optional Chat dismiss callback (avoids a store import cycle). */
  dismissChat?: () => void;
}

/**
 * Navigates the side panel to a node or file while preserving the Back trail when another item
 * or location is already open.
 */
export function navigateWithBack(index: AtlasIndex, target: NavigateTarget): boolean {
  const node = index.nodes.get(target.nodeId);
  if (!node) {
    notify("That item is no longer in the atlas.");
    return false;
  }

  const ui = useUi.getState();
  const focus = target.focus ?? true;
  const targetPath = target.path ?? null;
  const targetLine = target.line ?? null;
  const targetSection = target.section ?? null;
  const targetTab: InspectorTab = target.tab ?? "read";

  const currentNode = ui.selectedId ? index.nodes.get(ui.selectedId) : undefined;
  const currentFilePath =
    ui.openFile?.path ?? (currentNode ? (defaultFile(currentNode)?.path ?? null) : null);
  const samePlace =
    currentNode !== undefined &&
    currentNode.id === node.id &&
    (targetPath === null || targetPath === currentFilePath) &&
    targetLine === (ui.openFile?.line ?? null) &&
    targetSection === (ui.openFile?.section ?? null) &&
    targetTab === ui.tab;

  rememberReturnFocus(cardSelector(node.id));

  if (currentNode && !samePlace) {
    const aside = document.querySelector<HTMLElement>("aside");
    const backLabel =
      currentNode.kind === "doc"
        ? currentNode.name
        : currentFilePath
          ? `${currentNode.name} / ${currentFilePath}`
          : currentNode.name;
    ui.followLink(
      {
        nodeId: currentNode.id,
        path: currentFilePath,
        line: ui.openFile?.line ?? null,
        section: ui.openFile?.section ?? null,
        terms: [...(ui.openFile?.terms ?? [])],
        tab: ui.tab,
        scrollTop: aside?.scrollTop ?? 0,
        label: backLabel,
      },
      {
        nodeId: node.id,
        path: targetPath,
        line: targetLine,
        section: targetSection,
        ...(target.source !== undefined ? { source: target.source } : {}),
        focus,
        tab: targetTab,
        reveal: target.reveal ?? true,
        ...(target.revealOrigin ? { revealOrigin: target.revealOrigin } : {}),
        ...(target.revealTurnId ? { revealTurnId: target.revealTurnId } : {}),
      },
    );
  } else {
    ui.select(node.id, {
      reveal: target.reveal ?? true,
      ...(target.revealOrigin ? { revealOrigin: target.revealOrigin } : {}),
      ...(target.revealTurnId ? { revealTurnId: target.revealTurnId } : {}),
      ...(target.tab ? { tab: target.tab } : {}),
    });
    if (targetPath !== null) {
      ui.openFileAt(
        node.id,
        targetPath,
        targetLine,
        [],
        targetSection,
        target.source ?? null,
        focus,
      );
    }
  }

  if (target.yieldMobileChat && window.innerWidth < 768 && ui.chatOpen && !ui.chatMinimized) {
    if (target.dismissChat) target.dismissChat();
    else useUi.getState().minimizeChat();
  }
  if (focus) {
    if (targetLine === null && !targetSection) {
      focusInspector();
    } else {
      focusFirstSoon(['[aria-current="location"]', ...INSPECTOR_TARGETS]);
    }
  }
  return true;
}

/** Selects the node, reveals it on the map and opens the file at the line or section; false when it is gone. */
export function openAtlasLink(
  index: AtlasIndex,
  link: AtlasLink,
  dismissChat?: () => void,
): boolean {
  const node = index.nodes.get(link.nodeId);
  if (!node) {
    notify("That item is no longer in the atlas.");
    return false;
  }
  const file =
    link.path && hasFiles(node)
      ? node.files.find((item) => item.path === link.path)
      : (link.line !== null || link.section) && hasFiles(node)
        ? node.files[0]
        : undefined;
  const inside = file && link.line !== null && file.lines !== null && link.line <= file.lines;
  return navigateWithBack(index, {
    nodeId: node.id,
    path: file?.path ?? null,
    line: inside ? link.line : null,
    section: link.section ?? null,
    reveal: true,
    focus: true,
    yieldMobileChat: true,
    ...(dismissChat ? { dismissChat } : {}),
  });
}
