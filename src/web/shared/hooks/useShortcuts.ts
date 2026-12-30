import { useEffect, useEffectEvent } from "react";

export interface Shortcut {
  /** `event.key` in lower case. */
  key: string;
  /** Requires Ctrl or Cmd. */
  mod?: boolean;
  /** Fires even while the user is typing in a field or a menu is open. */
  global?: boolean;
  /** Returning `false` declines the shortcut so the browser keeps its default action. */
  run: () => boolean | void;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(input|textarea|select)$/i.test(target.tagName);
}

/** Popups stay in the page while they animate closed; those no longer count as open. */
export const OPEN_POPUP = ".overlay-popup:not([data-ending-style]):not([data-closed])";

/**
 * Menus jump to items by typed letters, so single-key shortcuts stay quiet while one is open,
 * including the moment between pressing its trigger and the popup appearing.
 */
function popupOpen(): boolean {
  const trigger = document.activeElement;
  const opening =
    trigger?.hasAttribute("aria-haspopup") && trigger.getAttribute("aria-expanded") === "true";
  return Boolean(opening) || document.querySelector(OPEN_POPUP) !== null;
}

export function useShortcuts(shortcuts: Shortcut[]): void {
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.altKey || event.defaultPrevented || event.repeat || event.isComposing) return;
    const mod = event.ctrlKey || event.metaKey;
    // Ctrl Shift Z is Redo elsewhere; only the exact chord a shortcut names may run it.
    if (mod && event.shiftKey) return;
    // Shortcuts with Ctrl or Cmd cannot clash with a menu's typed letters.
    const quiet = isTyping(event.target) || (!mod && popupOpen());
    for (const shortcut of shortcuts) {
      if (shortcut.key !== event.key.toLowerCase()) continue;
      if (Boolean(shortcut.mod) !== mod) continue;
      if (quiet && !shortcut.global) continue;
      if (shortcut.run() !== false) event.preventDefault();
      return;
    }
  });

  // Capture, because an open tooltip stops Escape from bubbling to the window.
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKey(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);
}
