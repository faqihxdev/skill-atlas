export interface PointerSpot {
  x: number;
  y: number;
}

/** A hand at rest on the mouse still makes the pointer tremble by about a pixel. */
const TREMBLE_PX = 2;

let lastSpot: PointerSpot | null = null;

export function notePointer(x: number, y: number): void {
  lastSpot = { x, y };
}

/** Where the pointer last was, or null before its first move. */
export function lastPointer(): PointerSpot | null {
  return lastSpot;
}

/**
 * Whether the pointer was really moved from `from` to `x`, `y`. The browser also sends enter
 * events when content slides under a resting pointer, and those name the spot it rests on. It
 * sends no move with them, so a move from an unknown spot is always real.
 */
export function pointerMoved(from: PointerSpot | null, x: number, y: number): boolean {
  return from === null || Math.hypot(x - from.x, y - from.y) >= TREMBLE_PX;
}
