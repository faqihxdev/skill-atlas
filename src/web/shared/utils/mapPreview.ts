import type { FocusEvent, PointerEvent } from "react";
import { useUi, type PreviewSource } from "../state/ui.ts";
import { lastPointer, pointerMoved, type PointerSpot } from "./pointer.ts";

/**
 * Set while the pointer rests on a link that slid under it, and that previews once the pointer
 * moves. `at` is null when the page has not seen the pointer move since it loaded.
 */
let resting: { at: PointerSpot | null } | null = null;

/**
 * Pointer and keyboard focus handlers for spatial map preview from Chat and the Inspector.
 * A link that scrolls under a resting pointer lights nothing until the pointer moves, touch taps
 * never leave a sticky preview, mouse click-focus does not preview (only keyboard
 * `:focus-visible`), and leave/blur clears only if this element still owns the active preview.
 */
export function previewHandlers(nodeIds: readonly string[], source: PreviewSource) {
  if (nodeIds.length === 0) return {};
  const light = () => {
    resting = null;
    useUi.getState().setMapPreview(nodeIds, source);
  };
  return {
    onPointerEnter: (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const at = lastPointer();
      if (at !== null && pointerMoved(at, event.clientX, event.clientY)) light();
      else resting = { at };
    },
    onPointerMove: (event: PointerEvent) => {
      if (resting !== null && pointerMoved(resting.at, event.clientX, event.clientY)) light();
    },
    // A click clears the preview, so moving on from the link it opened must not light it again.
    onPointerDown: () => {
      resting = null;
    },
    onPointerLeave: () => {
      resting = null;
      useUi.getState().clearMapPreview(source, nodeIds);
    },
    onFocus: (event: FocusEvent<HTMLElement>) => {
      const target = event.target instanceof HTMLElement ? event.target : event.currentTarget;
      if (target.matches(":focus-visible")) {
        useUi.getState().setMapPreview(nodeIds, source);
      }
    },
    onBlur: () => {
      useUi.getState().clearMapPreview(source, nodeIds);
    },
  };
}
