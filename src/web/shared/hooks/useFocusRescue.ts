import { useEffect, useRef } from "react";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import {
  clearPendingAtlasFocus,
  findingStopSelector,
  focusFirstSoon,
  onAtlasCommitted,
} from "../utils/focus.ts";

const FALLBACK_TARGETS = [
  "[data-finding-open]",
  "[data-finding-group-toggle]",
  '[role="tab"][aria-selected="true"]',
  "[data-dismissed-toggle]",
  "#findings-title",
  "#inspector-title",
  "#summary-title",
] as const;

const TOOLBAR_FALLBACK_TARGETS = [
  '[data-map-pill="global"] button[aria-label^="Provider lens"]',
  '[data-map-pill="global"] button',
  ...FALLBACK_TARGETS,
] as const;

function stopSelectorFrom(container: Element | null | undefined): string | null {
  const stop = container?.querySelector<HTMLElement>(
    "[data-finding-open], [data-finding-group-toggle]",
  );
  return stop ? findingStopSelector(stop) : null;
}

function ownFindingSelector(target: HTMLElement): string | null {
  if (!target.matches("[data-finding-open]")) return null;
  const base = findingStopSelector(target);
  if (!base) return null;
  const state = target.hasAttribute("data-finding-dismissed")
    ? "[data-finding-dismissed]"
    : ":not([data-finding-dismissed])";
  return `${base}${state}`;
}

/**
 * Tracks the last focused control inside the side panel or map toolbar. When a live atlas refresh
 * unmounts it or folds it away (for example, a finding dismissed from another tab or the last
 * problem clearing while Highlight on map has focus) and drops focus to `document.body`, moves focus to a surviving
 * neighbour without racing local action focus restores.
 */
export function useFocusRescue(index: AtlasIndex | null): void {
  const lastFocus = useRef<{ element: HTMLElement; region: "panel" | "toolbar" } | null>(null);
  const lastNeighbourSelectors = useRef<(string | null)[]>([]);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("aside")) {
        lastFocus.current = { element: target, region: "panel" };
        const selectors = [ownFindingSelector(target)];
        // The row's neighbour, then that of each item, lane or group around it. A lane or group
        // that only folded shut still has its own header, which comes before its neighbour.
        for (
          let row = target.closest("li");
          row !== null;
          row = row.parentElement?.closest("li") ?? null
        ) {
          const header = row.matches("[data-finding-group]")
            ? row.querySelector("[data-finding-group-toggle]")
            : null;
          if (header) selectors.push(findingStopSelector(header));
          selectors.push(stopSelectorFrom(row.nextElementSibling ?? row.previousElementSibling));
        }
        lastNeighbourSelectors.current = selectors;
      } else if (target instanceof HTMLElement && target.closest("[data-map-toolbar]")) {
        lastFocus.current = { element: target, region: "toolbar" };
        lastNeighbourSelectors.current = [];
      } else {
        lastFocus.current = null;
        lastNeighbourSelectors.current = [];
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      clearPendingAtlasFocus();
      const target = event.target;
      // Clicks on an SVG icon inside a button target an SVGElement, which is an Element, not an HTMLElement.
      if (
        !(target instanceof Element) ||
        (!target.closest("aside") && !target.closest("[data-map-toolbar]"))
      ) {
        lastFocus.current = null;
        lastNeighbourSelectors.current = [];
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      clearPendingAtlasFocus();
      onAtlasCommitted(null);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  useEffect(() => {
    if (onAtlasCommitted(index?.atlas ?? null)) return;
    const previous = lastFocus.current;
    if (!previous) return;
    if (previous.element.isConnected && !previous.element.closest("[inert]")) return;
    const neighbourSelectors = lastNeighbourSelectors.current;
    let frame1 = 0;
    let frame2 = 0;
    let frame3 = 0;
    // Wait past local two-frame `focusFirstSoon` restores so only genuinely orphaned focus is rescued.
    frame1 = requestAnimationFrame(() => {
      frame2 = requestAnimationFrame(() => {
        frame3 = requestAnimationFrame(() => {
          const active = document.activeElement;
          if (active !== null && active !== document.body && active !== document.documentElement) {
            return;
          }
          lastFocus.current = null;
          lastNeighbourSelectors.current = [];
          if (previous.region === "toolbar") {
            focusFirstSoon(TOOLBAR_FALLBACK_TARGETS);
          } else {
            focusFirstSoon([...neighbourSelectors, ...FALLBACK_TARGETS]);
          }
        });
      });
    });
    return () => {
      cancelAnimationFrame(frame1);
      cancelAnimationFrame(frame2);
      cancelAnimationFrame(frame3);
    };
  }, [index]);
}
