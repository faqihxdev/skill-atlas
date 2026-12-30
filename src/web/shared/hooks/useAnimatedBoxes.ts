import { useEffect, useRef, type RefObject } from "react";
import { DUR_BASE, DUR_SLOW, EASE_OUT_SOFT, motionMs } from "../utils/motion.ts";

export interface Box {
  x: number;
  y: number;
  w?: number;
  h: number;
  /** The group frame around it, whose edges hide it while the frame opens or closes. */
  frame?: string | undefined;
}

type Boxes = ReadonlyMap<string, Box>;

interface Glide {
  from: Boxes;
  to: Boxes;
  /** The clock comes first, then everything that keeps time with it. */
  animations: Animation[];
}

function differs(a: Box, b: Box): boolean {
  return (
    Math.abs(a.x - b.x) > 0.5 ||
    Math.abs(a.y - b.y) > 0.5 ||
    Math.abs((a.w ?? 0) - (b.w ?? 0)) > 0.5 ||
    Math.abs(a.h - b.h) > 0.5
  );
}

/** Where everything is drawn right now, so a fold that is undone halfway turns around in place. */
function drawnBoxes({ from, to, animations: [clock] }: Glide): Boxes {
  const progress = clock?.effect?.getComputedTiming().progress ?? 1;
  const between = (start: number, end: number) => start + (end - start) * progress;
  const drawn = new Map(to);
  for (const [id, end] of to) {
    const start = from.get(id);
    if (!start) continue;
    drawn.set(id, {
      ...end,
      x: between(start.x, end.x),
      y: between(start.y, end.y),
      ...(end.w === undefined ? {} : { w: between(start.w ?? end.w, end.w) }),
      h: between(start.h, end.h),
    });
  }
  return drawn;
}

const placed = ({ x, y }: Box) => `translate(${x}px, ${y}px)`;

/** The part of a box that shows inside its frame, below the header and within the 1 px border. */
function uncovered(box: Box, frame: Box, headerHeight: number): string {
  const top = frame.y + headerHeight - box.y;
  const right = frame.x + (frame.w ?? 0) - 1 - box.x;
  const bottom = frame.y + frame.h - 1 - box.y;
  const left = frame.x + 1 - box.x;
  return `rect(${top}px ${right}px ${bottom}px ${left}px)`;
}

/**
 * Leaves a picture of a node that React Flow is about to remove, to fade out where it was drawn
 * from the opacity the node had reached, in case that was still fading in.
 */
function leaveBehind(node: HTMLElement, box: Box, opacity: string): HTMLElement {
  const picture = node.cloneNode(true) as HTMLElement;
  picture.inert = true;
  picture.removeAttribute("data-id");
  picture.querySelector("[data-card-main]")?.remove();
  picture.style.transform = placed(box);
  // A copied element would play its entrance again.
  picture.querySelector<HTMLElement>(":scope > *")?.style.setProperty("animation", "none");
  node.after(picture);
  picture.animate([{ opacity }, { opacity: 0 }], {
    duration: motionMs(DUR_BASE),
    easing: EASE_OUT_SOFT,
    fill: "forwards",
  }).onfinish = () => picture.remove();
  return picture;
}

function glideTo(root: HTMLElement, last: Glide | null, to: Boxes, headerHeight: number): Glide {
  const from = last ? drawnBoxes(last) : to;
  for (const animation of last?.animations ?? []) animation.cancel();
  const animations: Animation[] = [];
  const timing = { duration: motionMs(DUR_SLOW), easing: EASE_OUT_SOFT };
  const moves = [...to].some(([id, box]) => differs(from.get(id) ?? box, box));
  if (!moves || timing.duration === 0) {
    delete root.dataset["gliding"];
    return { from: to, to, animations };
  }
  root.dataset["gliding"] = "";

  /** Keeps what a frame holds inside its edges as they pass over it, if the frame resizes. */
  const clip = (node: HTMLElement, start: Box, end: Box): Animation | null => {
    const before = end.frame === undefined ? undefined : from.get(end.frame);
    const after = end.frame === undefined ? undefined : to.get(end.frame);
    if (!before || !after || (before.w === after.w && before.h === after.h)) return null;
    const clipPath = [uncovered(start, before, headerHeight), uncovered(end, after, headerHeight)];
    return node.animate({ clipPath }, timing);
  };
  const nodes = () =>
    [...root.querySelectorAll<HTMLElement>(".react-flow__node[data-id]")].map(
      (node) => [node.dataset["id"] ?? "", node] as const,
    );

  const leaving = nodes().flatMap(([id, node]) => {
    const box = from.get(id);
    const frame = box?.frame === undefined ? undefined : to.get(box.frame);
    if (!box || to.has(id) || !frame || frame.h > headerHeight) return [];
    // Read before the first picture goes in, or each read would compute every style again.
    const { opacity } = getComputedStyle(node.firstElementChild ?? node);
    return [{ node, box, opacity }];
  });
  for (const { node, box, opacity } of leaving) {
    // Left out of `animations`, so a fold undone halfway does not uncover what is still fading.
    clip(leaveBehind(node, box, opacity), box, box);
  }
  // React Flow gets the new layout in an effect of its own, just before this one runs, and
  // redraws its nodes right after. By the next microtask they are in place and nothing is painted.
  queueMicrotask(() => {
    const clock = root.animate([], timing);
    clock.onfinish = () => {
      delete root.dataset["gliding"];
    };
    animations.push(clock);
    for (const [id, node] of nodes()) {
      const end = to.get(id);
      if (!end) continue;
      const start = from.get(id) ?? end;
      if (start.x !== end.x || start.y !== end.y) {
        animations.push(node.animate({ transform: [placed(start), placed(end)] }, timing));
      }
      const frame = node.querySelector(".group-frame");
      if (frame && (start.w !== end.w || start.h !== end.h)) {
        const width = [`${start.w}px`, `${end.w}px`];
        const height = [`${start.h}px`, `${end.h}px`];
        animations.push(frame.animate({ width, height }, timing));
      }
      const clipping = clip(node, start, end);
      if (clipping) animations.push(clipping);
    }
  });
  return { from, to, animations };
}

/**
 * Glides the map's nodes to a new layout over `--dur-slow` on `--ease-out-soft`, like the chevron
 * that turns with a group's fold. React and React Flow take the new layout in one step and the
 * browser draws the way there, so nothing renders per frame. New nodes appear in place, frames
 * open and close over what they hold, and under reduced motion everything stands at once.
 */
export function useAnimatedBoxes(
  root: RefObject<HTMLElement | null>,
  target: Boxes,
  headerHeight: number,
): void {
  const glide = useRef<Glide | null>(null);
  useEffect(() => {
    if (!root.current) return;
    glide.current = glideTo(root.current, glide.current, target, headerHeight);
  }, [root, target, headerHeight]);
}
