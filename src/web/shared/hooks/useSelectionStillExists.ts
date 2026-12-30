import { useEffect } from "react";
import { useUi } from "../state/ui.ts";
import { notify } from "../ui/Toasts.tsx";
import type { AtlasIndex } from "../utils/atlasIndex.ts";

/** When a rescan drops the selected node, the selection goes too and the owner is told why. */
export function useSelectionStillExists(index: AtlasIndex | null): void {
  useEffect(() => {
    if (!index) return;
    const { selectedId, select } = useUi.getState();
    if (!selectedId || index.nodes.has(selectedId)) return;
    select(null);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => document.querySelector<HTMLElement>("#summary-title")?.focus()),
    );
    const name = selectedId.slice(selectedId.indexOf(":") + 1);
    notify(`${name} is no longer on disk, so its details were closed.`);
  }, [index]);
}
