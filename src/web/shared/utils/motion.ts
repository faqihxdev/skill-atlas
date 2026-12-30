/*
 * The motion scale, mirrored from the `--dur-*` tokens in styles.css. `test/motionTokens.test.ts`
 * keeps the two in step.
 */

/** Press and selection fills. */
export const DUR_FAST = 100;
/** Hover, content fades, panel entrances, chevrons and fold opacity. */
export const DUR_BASE = 160;
/** Popovers, dialogs, panel width presets, zoom, fold height and tab indicators. */
export const DUR_MID = 220;
/** Group fold tweens, the mobile sheet and toasts. */
export const DUR_SLOW = 320;
/** Map connecting link draw-in (`--dur-link-draw`). */
export const DUR_LINK_DRAW = 520;
/** Map connecting link retract (`--dur-link-retract`). */
export const DUR_LINK_RETRACT = 240;
/** First-load lane cascade step (`--stagger-lane`). */
export const STAGGER_LANE = 70;
/** First-load row cascade step (`--stagger-row`). */
export const STAGGER_ROW = 14;

/** True when the owner asked the system for less motion. */
export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** A duration for movement the app starts itself, or none when the owner asked for less motion. */
export function motionMs(ms: number): number {
  return prefersReducedMotion() ? 0 : ms;
}

/** Solves one axis of a CSS cubic Bézier for `t`, by Newton steps with a bisection fallback. */
function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const ax = 3 * x1 - 3 * x2 + 1;
  const bx = 3 * x2 - 6 * x1;
  const cx = 3 * x1;
  const ay = 3 * y1 - 3 * y2 + 1;
  const by = 3 * y2 - 6 * y1;
  const cy = 3 * y1;
  const sampleX = (s: number) => ((ax * s + bx) * s + cx) * s;
  const sampleY = (s: number) => ((ay * s + by) * s + cy) * s;
  const slopeX = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let s = t;
    for (let step = 0; step < 6; step += 1) {
      const error = sampleX(s) - t;
      if (Math.abs(error) < 1e-6) return sampleY(s);
      const slope = slopeX(s);
      if (Math.abs(slope) < 1e-6) break;
      s -= error / slope;
    }
    let low = 0;
    let high = 1;
    s = t;
    for (let step = 0; step < 30; step += 1) {
      const x = sampleX(s);
      if (Math.abs(x - t) < 1e-6) break;
      if (x < t) low = s;
      else high = s;
      s = (low + high) / 2;
    }
    return sampleY(s);
  };
}

/** `--ease-out-soft` for `element.animate()`, which cannot read a CSS variable. */
export const EASE_OUT_SOFT = "cubic-bezier(0.22, 1, 0.36, 1)";
/** The same curve for tweens run from JavaScript. */
export const easeOutSoft = cubicBezier(0.22, 1, 0.36, 1);
