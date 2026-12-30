import { useLayoutEffect, type RefObject } from "react";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import { revealRangeInReadingView } from "../utils/focus.ts";
import { collectSearchMatches, SEARCH_HIGHLIGHT_NAME } from "../utils/searchHighlight.ts";

function highlightsRegistry(): HighlightRegistry | null {
  if (typeof CSS === "undefined" || !("highlights" in CSS) || typeof Highlight === "undefined") {
    return null;
  }
  return CSS.highlights;
}

function revealRange(
  container: HTMLElement,
  target: HTMLElement,
  ranges: readonly Range[],
  primaryIndex: number,
): void {
  const anchor = ranges[primaryIndex] ?? ranges[0];
  if (!anchor) return;
  const anchorRect = anchor.getBoundingClientRect();
  if (anchorRect.width === 0 && anchorRect.height === 0) return;

  const aside = container.closest("aside");
  if (aside) revealRangeInReadingView(aside, target, anchor);

  const postRect = anchor.getBoundingClientRect();
  let left = postRect.left;
  let right = postRect.right;
  for (let i = primaryIndex + 1; i < ranges.length; i += 1) {
    const rect = ranges[i]?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) continue;
    if (Math.abs(rect.top - postRect.top) > 24) break;
    left = Math.min(left, rect.left);
    right = Math.max(right, rect.right);
  }

  let el: HTMLElement | null =
    anchor.commonAncestorContainer instanceof HTMLElement
      ? anchor.commonAncestorContainer
      : anchor.commonAncestorContainer.parentElement;

  while (el && el !== container) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const overflowX = window.getComputedStyle(el).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") {
        const box = el.getBoundingClientRect();
        const pad = Math.min(24, box.width * 0.15);
        if (left < box.left + pad) {
          el.scrollLeft += left - (box.left + pad);
        } else if (right > box.right - pad) {
          const need = right - (box.right - pad);
          const maxShift = Math.max(0, left - (box.left + pad));
          el.scrollLeft += Math.min(need, maxShift);
        }
        return;
      }
    }
    el = el.parentElement;
  }
}

/**
 * Highlights `terms` inside the `[aria-current="location"]` block using the CSS Custom Highlight
 * API. When no term appears in the rendered block (for example a link URL or a Mermaid diagram),
 * falls back to the quiet block mark (`data-line-mark="true"`).
 */
export function useSearchHighlight(
  containerRef: RefObject<HTMLElement | null>,
  terms: readonly string[],
  revision: string,
): void {
  useLayoutEffect(() => {
    const registry = highlightsRegistry();
    if (terms.length === 0) {
      registry?.delete(SEARCH_HIGHLIGHT_NAME);
      return;
    }

    const container = containerRef.current;
    if (!container) return;
    let revealed = false;

    const apply = () => {
      const target = container.querySelector<HTMLElement>('[aria-current="location"]');
      if (!target) {
        registry?.delete(SEARCH_HIGHLIGHT_NAME);
        return;
      }
      if (!registry) {
        target.setAttribute("data-line-mark", "true");
        return;
      }
      const scope = target.querySelector<HTMLElement>('[data-marked-line="true"]') ?? target;
      const { ranges, primaryIndex } = collectSearchMatches(scope, terms);
      if (ranges.length === 0) {
        registry.delete(SEARCH_HIGHLIGHT_NAME);
        target.setAttribute("data-line-mark", "true");
      } else {
        target.setAttribute("data-line-mark", "words");
        registry.set(SEARCH_HIGHLIGHT_NAME, new Highlight(...ranges));
        if (!revealed) {
          revealed = true;
          if (matchingInspectorScroll(useUi.getState()) === null) {
            revealRange(container, target, ranges, primaryIndex);
          }
        }
      }
    };

    apply();

    // Mermaid diagrams swap their loading <pre> for a <figure> asynchronously; re-apply on swaps.
    const observer = new MutationObserver(apply);
    observer.observe(container, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      registry?.delete(SEARCH_HIGHLIGHT_NAME);
    };
  }, [containerRef, terms, revision]);
}
