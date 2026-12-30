import type { Viewport } from "@xyflow/react";
import { useUi } from "../../shared/state/ui.ts";
import { DUR_FAST, motionMs } from "../../shared/utils/motion.ts";
import {
  lastPointer,
  notePointer,
  pointerMoved,
  type PointerSpot,
} from "../../shared/utils/pointer.ts";

/**
 * Suppresses synthetic pointer-enter events after a scripted map pan or zoom until the pointer
 * actually moves away from its pre-pan coordinates, so a card sliding under a stationary cursor
 * cannot hijack the lit links. Also counts manual camera moves (user pan/wheel, toolbar zoom,
 * and Fit) so turning off Problems restores the prior view only when the owner never moved it.
 */
let suppressed = false;
let leaving: { id: string; timer: number } | null = null;
let suppressedAt: PointerSpot | null = null;
let manualCameraCount = 0;
let pendingFocusClearFocus: readonly string[] | null = null;
let suppressNextFocusPan = false;
let flight: { view: Viewport; seq: number } | null = null;
let afterMove: (() => void) | null = null;

export function suppressCardHover(): void {
  suppressed = true;
  suppressedAt = lastPointer();
}

function releaseHover(): void {
  suppressed = false;
  suppressedAt = null;
  const run = afterMove;
  afterMove = null;
  run?.();
}

/** Holds hover off like a scripted move, and runs `callback` once the pointer really moves. */
export function whenPointerMoves(callback: () => void): void {
  suppressCardHover();
  afterMove = callback;
}

export function noteManualCameraMove(): void {
  manualCameraCount += 1;
}

export function manualCameraSeq(): number {
  return manualCameraCount;
}

/** Notes a scripted move to `view` until `landed` resolves. */
export function trackFlight(view: Viewport, landed: Promise<unknown>): void {
  const move = { view, seq: manualCameraCount };
  flight = move;
  void landed.then(() => {
    if (flight === move) flight = null;
  });
}

/** The view a scripted move under way ends at, or null without one or once the owner takes over. */
export function flightTarget(): Viewport | null {
  return flight?.seq === manualCameraCount ? flight.view : null;
}

export function requestFocusClearFocus(preferredIds: readonly string[]): void {
  pendingFocusClearFocus = [...preferredIds];
}

export function consumeFocusClearFocus(): readonly string[] | null {
  const ids = pendingFocusClearFocus;
  pendingFocusClearFocus = null;
  return ids;
}

export function muteNextFocusPan(): void {
  suppressNextFocusPan = true;
}

export function takeMutedFocusPan(): boolean {
  if (!suppressNextFocusPan) return false;
  suppressNextFocusPan = false;
  return true;
}

export function notePointerMove(clientX: number, clientY: number): void {
  notePointer(clientX, clientY);
  if (suppressed && pointerMoved(suppressedAt, clientX, clientY)) releaseHover();
}

/** Returns true only when hover is suppressed and the pointer is still at its pre-pan spot. */
export function isGhostHover(clientX: number, clientY: number): boolean {
  notePointerMove(clientX, clientY);
  return suppressed;
}

/** True for the pointer move that ends a hold on hover, so the card it rested on can light. */
export function endsHoverHold(clientX: number, clientY: number): boolean {
  return suppressed && !isGhostHover(clientX, clientY);
}

function cancelLeave(): void {
  if (leaving) window.clearTimeout(leaving.timer);
  leaving = null;
}

/** Lights a card or folded group at once. */
export function lightHover(id: string): void {
  cancelLeave();
  useUi.getState().setHovered(id);
}

/** Takes the light off at once: off `id` only, or off whatever is lit. */
export function clearHover(id?: string): void {
  const { hoveredId, setHovered } = useUi.getState();
  if (hoveredId === null || (id !== undefined && hoveredId !== id)) return;
  cancelLeave();
  setHovered(null);
}

/** Holds the light a beat after the pointer leaves, so crossing the gap to the next card never flashes the map. */
export function leaveHover(id: string): void {
  if (useUi.getState().hoveredId !== id) return;
  cancelLeave();
  const hold = motionMs(DUR_FAST);
  if (hold === 0) clearHover(id);
  else leaving = { id, timer: window.setTimeout(() => clearHover(id), hold) };
}

/** Cuts that beat short once no other card can follow: the pointer left the map or clicked past the cards. */
export function finishLeave(): void {
  if (leaving) clearHover(leaving.id);
}
