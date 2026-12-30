import { DUR_FAST } from "./motion.ts";

/**
 * Runs `callback` before the next frame is drawn, and returns a way to call it off. A hidden tab
 * draws no frames, so a timer stands in there, also when the tab is hidden during the wait.
 */
export function onNextFrame(callback: () => void): () => void {
  let frame = 0;
  let timer = 0;
  const cancel = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", wait);
  };
  const run = () => {
    cancel();
    callback();
  };
  const wait = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    if (document.hidden) timer = window.setTimeout(run, DUR_FAST);
    else frame = requestAnimationFrame(run);
  };
  document.addEventListener("visibilitychange", wait);
  wait();
  return cancel;
}

/** Resolves once the next frame is drawn, or at once in a hidden tab, which draws none. */
export function nextPaint(): Promise<void> {
  if (document.hidden) return Promise.resolve();
  return new Promise((resolve) => {
    // A frame's own callbacks run before it is drawn, and a timer set in one runs after.
    onNextFrame(() => setTimeout(resolve, 0));
  });
}
