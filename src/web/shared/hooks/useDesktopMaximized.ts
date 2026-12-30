import { useSyncExternalStore } from "react";
import { reportError } from "../api/report.ts";
import { desktop } from "../utils/desktop.ts";

let maximized = false;
const listeners = new Set<() => void>();

function refresh(): void {
  desktop
    ?.isMaximized()
    .then((next) => {
      if (next === maximized) return;
      maximized = next;
      for (const listener of listeners) listener();
    })
    .catch((error: unknown) => reportError("desktop-window", error));
}

/** Maximizing, restoring and snapping all resize the page, so a resize is when to ask again. */
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("resize", refresh);
    refresh();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener("resize", refresh);
  };
}

/** Whether the desktop window is maximized; always false in a browser. */
export function useDesktopMaximized(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => maximized,
    () => false,
  );
}
