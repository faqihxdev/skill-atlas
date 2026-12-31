import { Component, createRef, type ReactNode } from "react";
import { DUR_BASE, DUR_MID, prefersReducedMotion } from "../utils/motion.ts";

const FLIP_ID = "finding-flip";
/** `--ease-out-soft`; the Web Animations API cannot read a CSS variable. */
const EASE_OUT_SOFT = "cubic-bezier(0.22, 1, 0.36, 1)";
/** Past this, a glide sweeps across the panel, so the row fades in where it lands instead. */
const MAX_GLIDE_PX = 120;

/**
 * Fades a row in where it lands. `covered` px of its foot still lie under rows gliding down out of
 * its way, so it is revealed from the top in step with their glide, and two rows never draw over
 * each other.
 */
function fadeIn(item: HTMLElement, covered = 0): void {
  if (covered < 0.5) {
    item.animate(
      [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: DUR_BASE, easing: EASE_OUT_SOFT, id: FLIP_ID },
    );
    return;
  }
  item.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: DUR_BASE,
    easing: EASE_OUT_SOFT,
    id: FLIP_ID,
  });
  item.animate([{ clipPath: `inset(0 0 ${covered}px 0)` }, { clipPath: "inset(0 0 0 0)" }], {
    duration: DUR_MID,
    easing: EASE_OUT_SOFT,
    id: FLIP_ID,
  });
}

/**
 * How far rows gliding down still overlap the foot of `item` when the glide starts. Each such row
 * moves on the same curve and duration as the reveal, so clipping that much and easing it to none
 * keeps the item's visible edge at or above their tops throughout.
 */
function coveredFoot(
  item: HTMLElement,
  boxes: ReadonlyMap<HTMLElement, DOMRect>,
  shift: ReadonlyMap<HTMLElement, number>,
): number {
  const box = boxes.get(item);
  if (!box) return 0;
  const own = shift.get(item.parentElement?.closest<HTMLElement>("[data-flip]") ?? item) ?? 0;
  let covered = 0;
  for (const [other, moved] of shift) {
    const otherBox = boxes.get(other);
    if (!otherBox || other.contains(item) || item.contains(other)) continue;
    const gap = otherBox.top - box.bottom;
    // A row below this one starts drawn `lag` px above its place, relative to this row's own glide.
    const lag = own - moved;
    if (gap >= -0.5 && lag > 0) covered = Math.max(covered, lag - gap);
  }
  return Math.min(box.height, Math.max(0, covered));
}

/** Each row's and group's top, by `data-flip` key, relative to the list, as drawn this frame. */
function measureTops(list: HTMLElement): Map<string, number> {
  const top = list.getBoundingClientRect().top;
  const tops = new Map<string, number>();
  for (const item of list.querySelectorAll<HTMLElement>("[data-flip]")) {
    tops.set(item.dataset.flip ?? "", item.getBoundingClientRect().top - top);
  }
  return tops;
}

/**
 * Glides rows that moved a little from where they were drawn to where they now sit, and fades new
 * rows and rows that moved far in where they land.
 * A row inside a group that also moves takes only its own share, so offsets never add up twice.
 */
function playMoves(list: HTMLElement, before: Map<string, number>): void {
  const items = [...list.querySelectorAll<HTMLElement>("[data-flip]")];
  for (const item of items) {
    for (const animation of item.getAnimations()) {
      if (animation.id === FLIP_ID) animation.cancel();
    }
  }
  const top = list.getBoundingClientRect().top;
  // Where everything sits, measured before any glide offsets a box.
  const boxes = new Map(items.map((item) => [item, item.getBoundingClientRect()]));
  const shift = new Map<HTMLElement, number>();
  for (const item of items) {
    const was = before.get(item.dataset.flip ?? "");
    const box = boxes.get(item);
    if (was !== undefined && box) shift.set(item, was - (box.top - top));
  }
  const faded = new Set<HTMLElement>();
  for (const item of items) {
    const owner = item.parentElement?.closest<HTMLElement>("[data-flip]");
    const parent = owner && list.contains(owner) ? owner : null;
    // A row inside a group that fades in fades with it.
    if (parent && faded.has(parent)) {
      faded.add(item);
      continue;
    }
    const moved = shift.get(item);
    if (moved === undefined) {
      const keepsRows = [...item.querySelectorAll<HTMLElement>("[data-flip]")].some((inner) =>
        before.has(inner.dataset.flip ?? ""),
      );
      if (keepsRows) continue;
      faded.add(item);
      fadeIn(item, coveredFoot(item, boxes, shift));
      continue;
    }
    const dy = moved - (parent ? (shift.get(parent) ?? 0) : 0);
    if (Math.abs(dy) < 0.5) continue;
    if (Math.abs(dy) > MAX_GLIDE_PX) {
      faded.add(item);
      fadeIn(item);
      continue;
    }
    item.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
      duration: DUR_MID,
      easing: EASE_OUT_SOFT,
      id: FLIP_ID,
    });
  }
}

interface MovingListProps {
  /** Changes when rows come, go or regroup; other renders measure nothing. */
  layoutKey: string;
  label: string | undefined;
  stops: boolean;
  className: string;
  children: ReactNode;
}

/**
 * A list of findings whose rows glide to their new places when some come or go. A class, because
 * only `getSnapshotBeforeUpdate` reads the page after React has the new rows and before it changes
 * the DOM, which is where a glide starts.
 */
export class MovingList extends Component<MovingListProps> {
  private readonly list = createRef<HTMLUListElement>();

  override getSnapshotBeforeUpdate(previous: MovingListProps): Map<string, number> | null {
    const list = this.list.current;
    if (!list || previous.layoutKey === this.props.layoutKey || prefersReducedMotion()) {
      return null;
    }
    if (!list.checkVisibility({ visibilityProperty: true })) return null;
    return measureTops(list);
  }

  override componentDidUpdate(
    _previous: MovingListProps,
    _state: unknown,
    before: Map<string, number> | null,
  ): void {
    if (before && this.list.current) playMoves(this.list.current, before);
  }

  override render() {
    const { label, stops, className, children } = this.props;
    return (
      <ul
        ref={this.list}
        aria-label={label}
        data-findings-list={stops ? "" : undefined}
        className={className || undefined}
      >
        {children}
      </ul>
    );
  }
}
