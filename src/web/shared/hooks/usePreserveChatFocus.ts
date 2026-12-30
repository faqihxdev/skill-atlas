import { useLayoutEffect, type RefObject } from "react";
import { useUi } from "../state/ui.ts";
import type { ChatLayout } from "../utils/chatLayout.ts";

type SavedChatFocus =
  | {
      kind: "input";
      start: number | null;
      end: number | null;
      direction: "forward" | "backward" | "none" | null;
    }
  | { kind: "dock-toggle" };

// React Compiler takes these for constants, so a copy of one kept in the hook would follow its later
// changes. Only plain functions, which it leaves alone, copy them.
let activeChatFocus: SavedChatFocus | null = null;
let pendingRemountFocus: SavedChatFocus | null = null;
let pendingToken = 0;

function readInputFocus(input: HTMLTextAreaElement): SavedChatFocus {
  return {
    kind: "input",
    start: input.selectionStart,
    end: input.selectionEnd,
    direction: input.selectionDirection,
  };
}

function focusFromElement(panel: HTMLElement, target: EventTarget | null): SavedChatFocus | null {
  if (!(target instanceof HTMLElement) || !panel.contains(target)) return null;
  if (target instanceof HTMLTextAreaElement && target.hasAttribute("data-chat-input")) {
    return readInputFocus(target);
  }
  if (target.hasAttribute("data-chat-dock-toggle")) {
    return { kind: "dock-toggle" };
  }
  return null;
}

/** Leaves the focus a closing copy of the panel held to the copy that opens in its place. */
function leaveRemountFocus(panel: HTMLElement): void {
  const ui = useUi.getState();
  let saved = activeChatFocus;
  activeChatFocus = null;
  if (saved === null || !ui.chatOpen || ui.chatMinimized || ui.paletteOpen) return;
  if (saved.kind === "input") {
    const input = panel.querySelector<HTMLTextAreaElement>("[data-chat-input]");
    if (input) saved = readInputFocus(input);
  }
  pendingRemountFocus = saved;
  const token = ++pendingToken;
  requestAnimationFrame(() => {
    if (pendingToken === token) pendingRemountFocus = null;
  });
}

function takeRemountFocus(): SavedChatFocus | null {
  const saved = pendingRemountFocus;
  if (saved === null) return null;
  pendingRemountFocus = null;
  pendingToken += 1;
  return saved;
}

/**
 * Preserves keyboard focus and exact composer selection across `<ChatPanel>` remounts triggered by
 * docked <-> floating <-> mobile-tab presentation switches while Chat remains open.
 */
export function usePreserveChatFocus(
  panelRef: RefObject<HTMLElement | null>,
  panelOpen: boolean,
  presentation: ChatLayout["presentation"],
): void {
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panelOpen || !panel) return;

    const restore = takeRemountFocus();
    if (restore !== null) {
      const blocked =
        useUi.getState().paletteOpen || document.querySelector('[role="dialog"]:not(.toast)');
      if (!blocked) {
        if (restore.kind === "input") {
          const input = panel.querySelector<HTMLTextAreaElement>("[data-chat-input]");
          if (input) {
            input.focus({ preventScroll: true });
            if (restore.start !== null && restore.end !== null) {
              input.setSelectionRange(restore.start, restore.end, restore.direction ?? undefined);
            }
            activeChatFocus = readInputFocus(input);
          }
        } else {
          const toggle = panel.querySelector<HTMLElement>("[data-chat-dock-toggle]");
          if (toggle) {
            toggle.focus({ preventScroll: true });
            activeChatFocus = { kind: "dock-toggle" };
          } else {
            const input = panel.querySelector<HTMLTextAreaElement>("[data-chat-input]");
            if (input) {
              input.focus({ preventScroll: true });
              activeChatFocus = readInputFocus(input);
            }
          }
        }
      }
    } else {
      activeChatFocus = focusFromElement(panel, document.activeElement);
    }

    const onFocusIn = (event: FocusEvent) => {
      activeChatFocus = focusFromElement(panel, event.target);
    };
    const onInput = (event: Event) => {
      if (
        event.target instanceof HTMLTextAreaElement &&
        event.target.hasAttribute("data-chat-input")
      ) {
        activeChatFocus = readInputFocus(event.target);
      }
    };
    const onSelectionChange = () => {
      const active = document.activeElement;
      if (
        active instanceof HTMLTextAreaElement &&
        panel.contains(active) &&
        active.hasAttribute("data-chat-input")
      ) {
        activeChatFocus = readInputFocus(active);
      }
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || !event.target.isConnected) return;
      if (!document.hasFocus() || event.target.getClientRects().length === 0) return;
      const next = event.relatedTarget;
      if (!(next instanceof Node && panel.contains(next))) {
        activeChatFocus = null;
      }
    };

    panel.addEventListener("focusin", onFocusIn);
    panel.addEventListener("input", onInput);
    panel.addEventListener("focusout", onFocusOut);
    document.addEventListener("selectionchange", onSelectionChange);

    return () => {
      panel.removeEventListener("focusin", onFocusIn);
      panel.removeEventListener("input", onInput);
      panel.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("selectionchange", onSelectionChange);
      leaveRemountFocus(panel);
    };
  }, [panelRef, panelOpen, presentation]);
}
