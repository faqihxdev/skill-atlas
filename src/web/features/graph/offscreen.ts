/** A box in px from the map's top left corner. */
export interface PaneBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The part of the map where cards can be seen. */
export interface MapRoom {
  width: number;
  height: number;
  /** Where the controls and notices along the top end. */
  top: number;
  /** The top left corner of floating Chat or its pill, which cover the map's lower right. */
  chat: { left: number; top: number } | null;
}

export type CueSide = "left" | "right" | "top" | "bottom";

/** Room for a cue against one edge of the map. */
export interface CueSpot {
  side: CueSide;
  left: number;
  top: number;
  width: number;
}

/** With less than this of a card in view, there is too little to know it by. */
const SLIVER = 12;
const EDGE_GAP = 12;
/** A touch target's height. A shorter cue sits in the middle of it, or against its edge. */
export const CUE_HEIGHT = 44;
const CUE_WIDTH = 240;
/** Room for the icon, the arrow and a few letters. */
const CUE_MIN_WIDTH = 96;

/** Whether enough of a box shows on the map, outside floating Chat, to know it by. */
export function isShown(box: PaneBox, { width, height, chat }: MapRoom): boolean {
  const onMap =
    box.right > SLIVER &&
    box.left < width - SLIVER &&
    box.bottom > SLIVER &&
    box.top < height - SLIVER;
  const behindChat = chat !== null && box.left > chat.left - SLIVER && box.top > chat.top - SLIVER;
  return onMap && !behindChat;
}

/** Whether as much of a box shows in what the controls and Chat leave free of a map they nearly fill. */
export function isUncovered(box: PaneBox, { width, height, top, chat }: MapRoom): boolean {
  const reaches = (from: number, to: number, low: number, high: number) =>
    Math.min(to, high) - Math.max(from, low) > Math.min(SLIVER, (to - from) / 2);
  const within = (right: number, bottom: number) =>
    reaches(box.left, box.right, 0, right) && reaches(box.top, box.bottom, top, bottom);
  return chat === null
    ? within(width, height)
    : within(chat.left, height) || within(width, chat.top);
}

/** The ways a hidden box can be pointed at: how far it is, and where a cue could stand. */
function waysTo(box: PaneBox, room: MapRoom) {
  const { width, height, chat } = room;
  const beside: PaneBox = {
    left: EDGE_GAP,
    top: room.top + EDGE_GAP,
    right: Math.min(width, chat?.left ?? width) - EDGE_GAP,
    bottom: height - EDGE_GAP,
  };
  const above: PaneBox = {
    ...beside,
    right: width - EDGE_GAP,
    bottom: Math.min(height, chat?.top ?? height) - EDGE_GAP,
  };
  const across = Math.max(box.left + SLIVER - width, SLIVER - box.right);
  const down = Math.max(box.top + SLIVER - height, SLIVER - box.bottom);
  const way = (side: CueSide, far: number, ...strips: PaneBox[]) => ({ box, side, far, strips });
  if (across >= 0 && across >= down) {
    return [
      box.left > 0 ? way("right", across, above, beside) : way("left", across, beside, above),
    ];
  }
  if (down >= 0) {
    return [box.top > 0 ? way("bottom", down, beside, above) : way("top", down, above, beside)];
  }
  return chat === null
    ? []
    : [
        way("right", box.left + SLIVER - chat.left, beside),
        way("bottom", box.top + SLIVER - chat.top, above),
      ];
}

const isRoomy = (strip: PaneBox) =>
  strip.right - strip.left >= CUE_MIN_WIDTH && strip.bottom - strip.top >= CUE_HEIGHT;

/** Centres `size` on the middle of a span, kept between `low` and `high`. */
const centred = (from: number, to: number, size: number, low: number, high: number) =>
  Math.max(low, Math.min(high - size, (from + to - size) / 2));

/**
 * Where to point at the nearest of `boxes` when none of them shows: against the edge of the map it
 * lies past, or of the Chat it lies behind, clear of the controls and of Chat. Null when one shows
 * or nothing would fit.
 */
export function cueSpot(boxes: readonly PaneBox[], room: MapRoom): CueSpot | null {
  if (boxes.some((box) => isShown(box, room))) return null;
  const [nearest] = boxes
    .flatMap((box) => waysTo(box, room))
    .flatMap(({ strips, ...way }) => {
      const strip = strips.find(isRoomy);
      return strip ? [{ ...way, strip }] : [];
    })
    .sort((a, b) => a.far - b.far);
  if (!nearest) return null;
  const { box, side, strip } = nearest;
  const width = Math.min(CUE_WIDTH, strip.right - strip.left);
  const left =
    side === "left"
      ? strip.left
      : side === "right"
        ? strip.right - width
        : centred(box.left, box.right, width, strip.left, strip.right);
  const top =
    side === "top"
      ? strip.top
      : side === "bottom"
        ? strip.bottom - CUE_HEIGHT
        : centred(box.top, box.bottom, CUE_HEIGHT, strip.top, strip.bottom);
  return { side, left: Math.round(left), top: Math.round(top), width: Math.round(width) };
}
