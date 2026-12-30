import { useEffect } from "react";
import { consumeIgnoredPop, handleBrowserPop, useUi } from "../state/ui.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import { focusInspector } from "../utils/focus.ts";

/** Keeps browser Back/Forward in sync with in-panel link jumps. */
export function useReadingHistory(index: AtlasIndex | null): void {
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      if (consumeIgnoredPop()) return;
      handleBrowserPop(event.state, index);
      if (useUi.getState().selectedId) focusInspector({ preserveScroll: true });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowLeft") {
        if (useUi.getState().backStack.length > 0) {
          event.preventDefault();
          useUi.getState().goBack();
          focusInspector({ preserveScroll: true });
        }
      }
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [index]);
}
