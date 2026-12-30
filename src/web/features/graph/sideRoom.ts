/** A map that narrows has slid its view left, from where it stood while the map was `width` wide. */
interface Slide {
  from: number;
  to: number;
  zoom: number;
  width: number;
}

export interface SideRoom {
  /** How wide the map was when it last settled. */
  width: number;
  slide: Slide | null;
}

/** Less than this to gain is not worth moving the map for. */
const LEAST = 1;

/**
 * Where a view stands in a map that settled at `width`. A narrower map slides left over empty
 * canvas, down to `pad` from its edge, for as long as its right side is cut off, and never further
 * than it narrowed. With the width back it returns to where it stood, unless it has moved since.
 */
export function sideRoomAt(
  view: { x: number; zoom: number },
  bounds: { x: number; width: number },
  room: SideRoom,
  width: number,
  pad: number,
): { x: number; room: SideRoom } {
  const { slide } = room;
  const still = slide !== null && slide.to === view.x && slide.zoom === view.zoom;
  const home = still ? slide : { from: view.x, width: room.width };
  const left = home.from + bounds.x * view.zoom;
  const cutOff = left + bounds.width * view.zoom + pad - width;
  const shift = Math.min(left - pad, cutOff, home.width - width);
  if (shift < LEAST) return { x: home.from, room: { width, slide: null } };
  const x = home.from - shift;
  return {
    x,
    room: { width, slide: { from: home.from, to: x, zoom: view.zoom, width: home.width } },
  };
}
