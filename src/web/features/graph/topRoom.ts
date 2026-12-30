/** The room a view of the map leaves for the controls and notices along its top edge. */
export interface TopRoom {
  /** Where the lowest of them ended when the view was set, in px from the top of the map. */
  bottom: number;
  /** How far the map has moved down since, to keep the lane names clear of them. */
  nudge: number;
}

interface View {
  x: number;
  y: number;
  zoom: number;
}

/** Kept between the controls and the lane names below them. */
const NAME_GAP = 12;
/** A bigger move would push more off a short map than it uncovers. */
const MOST_OF_MAP = 0.4;
/** A name that starts this far above the map, or further, ends before the controls begin. */
const GONE = -14;

/**
 * How far to move the map now that the controls along the top end at `bottom` and the lane names
 * start at `names`. Controls that grew over the names push the map down; controls that shrank let
 * it back up by what it was moved. Names the owner scrolled under the controls stay there.
 */
export function topShift(names: number, room: TopRoom, bottom: number, mapHeight: number): number {
  const covered = bottom + NAME_GAP - names;
  if (bottom > room.bottom) {
    const grewOver = names >= room.bottom && covered > 1;
    return grewOver && covered <= mapHeight * MOST_OF_MAP ? covered : 0;
  }
  return bottom < room.bottom && room.nudge > 0 ? Math.max(-room.nudge, Math.min(0, covered)) : 0;
}

/** Whether a lane name at `name` is level with controls that end at `top`. */
export function isNameCovered(name: number, view: View, top: number): boolean {
  const at = view.y + name * view.zoom;
  return at > GONE && at < top + NAME_GAP - 1;
}

/**
 * A view that shows `cards`, moved down until no lane name is level with controls that end at
 * `top`. Where that would push the cards below `bottom` it zooms out too, down to `minZoom`. A view
 * with no room for both stays as it is.
 */
export function clearNames(
  view: View,
  names: readonly number[],
  cards: { x: number; y: number; width: number; height: number },
  { top, bottom }: { top: number; bottom: number },
  minZoom: number,
): View {
  const covers = (next: View) => names.some((name) => isNameCovered(name, next, top));
  if (!covers(view)) return view;
  const start = top + NAME_GAP;
  const middle = cards.x + cards.width / 2;
  const [best] = names
    .filter((name) => view.y + name * view.zoom < start)
    .map((name) => {
      const toEnd = Math.max(1, cards.y + cards.height - name);
      const zoom = Math.min(view.zoom, (bottom - start) / toEnd);
      return { x: view.x + middle * (view.zoom - zoom), y: start - name * zoom, zoom };
    })
    .filter((next) => next.zoom >= Math.min(minZoom, view.zoom) && !covers(next))
    .sort((a, b) => b.zoom - a.zoom || a.y - b.y);
  return best ?? view;
}
