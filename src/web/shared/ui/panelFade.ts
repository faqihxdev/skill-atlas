import { DUR_BASE, DUR_FAST, motionMs } from "../utils/motion.ts";

/** `.panel-in` elements whose CSS entrance animation is actively running. */
const activePanelFades = new WeakSet<Element>();
/** `.panel-in` elements whose initial entrance has ended or been skipped. */
const settledPanelFades = new WeakSet<Element>();

const SETTLE_FALLBACK_MS = DUR_BASE + DUR_FAST;

/** Tracks a `.panel-in` element's CSS entrance lifecycle without reading computed styles. */
export function trackPanelFade(element: HTMLDivElement | null): (() => void) | undefined {
  if (!element) return undefined;
  if (motionMs(DUR_BASE) === 0) {
    settledPanelFades.add(element);
    return undefined;
  }
  let fallback: number | undefined = window.setTimeout(() => {
    fallback = undefined;
    if (!activePanelFades.has(element)) settledPanelFades.add(element);
  }, SETTLE_FALLBACK_MS);

  const clearFallback = () => {
    if (fallback !== undefined) {
      window.clearTimeout(fallback);
      fallback = undefined;
    }
  };
  const onStart = (event: AnimationEvent) => {
    if (event.target !== element) return;
    clearFallback();
    settledPanelFades.delete(element);
    activePanelFades.add(element);
  };
  const onEnd = (event: AnimationEvent) => {
    if (event.target !== element) return;
    clearFallback();
    activePanelFades.delete(element);
    settledPanelFades.add(element);
  };

  element.addEventListener("animationstart", onStart);
  element.addEventListener("animationend", onEnd);
  element.addEventListener("animationcancel", onEnd);
  return () => {
    clearFallback();
    element.removeEventListener("animationstart", onStart);
    element.removeEventListener("animationend", onEnd);
    element.removeEventListener("animationcancel", onEnd);
    activePanelFades.delete(element);
  };
}

/** Whether a `.panel-in` ancestor is still playing (or about to start) its CSS entrance fade. */
export function isPanelFading(panel: Element): boolean {
  return activePanelFades.has(panel) || !settledPanelFades.has(panel);
}
