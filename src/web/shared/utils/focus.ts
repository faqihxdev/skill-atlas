import type { KeyboardEvent } from "react";
import type { Atlas } from "../../../shared/atlas.ts";
import { consumeRestoredFocusHref, useUi } from "../state/ui.ts";

/** Selector of the element that opened the details panel, to return focus to when it closes. */
let returnTo: string | null = null;

/** The map toolbar's Chat button, whatever agent its label names. */
export const CHAT_TOGGLE = '[data-map-pill="global"] [data-chat-toggle]';

export function cardSelector(nodeId: string): string {
  return `[data-card-main="${CSS.escape(nodeId)}"]`;
}

/** The header button of a skill group's frame on the map. */
export function groupSelector(groupId: string): string {
  return `[data-group-toggle="${CSS.escape(groupId)}"]`;
}

export function findingSelector(findingId: string): string {
  return `[data-finding-open="${CSS.escape(findingId)}"]`;
}

export function findingGroupSelector(groupId: string): string {
  return `[data-finding-group-toggle="${CSS.escape(groupId)}"]`;
}

export function findingStopSelector(stop: Element): string | null {
  const open = stop.getAttribute("data-finding-open");
  if (open !== null) return findingSelector(open);
  const toggle = stop.getAttribute("data-finding-group-toggle");
  return toggle === null ? null : findingGroupSelector(toggle);
}

/** What focus steps through in a list of findings: open rows, and the headers that fold them. */
const FINDING_STOPS = "[data-finding-open], [data-finding-group-toggle]";

/**
 * The stop nearest a finding's row that matches `only`, next one first, so focus steps on through
 * the list and across group boundaries. The header of the row's own group is skipped: that group may
 * not survive the change.
 */
export function neighbourStop(row: Element | null, only = "*"): string | null {
  const list = row?.closest("[data-findings-list]");
  const own = row?.querySelector("[data-finding-open]");
  if (!list || !own) return null;
  const ownToggle = row
    ?.closest("[data-finding-group]")
    ?.querySelector("[data-finding-group-toggle]");
  const stops = [...list.querySelectorAll(FINDING_STOPS)].filter(
    (stop) => stop === own || (stop !== ownToggle && stop.matches(only)),
  );
  const at = stops.indexOf(own);
  const next = stops[at + 1] ?? stops[at - 1];
  return next ? findingStopSelector(next) : null;
}

/** Where focus goes once an undone finding is back but the severity filter or another view hides it. */
export const UNDO_FALLBACKS = [
  '[aria-label="Show findings of"] [aria-pressed="true"]',
  "#findings-title",
  'aside [role="tab"][aria-selected="true"]',
  "#inspector-title",
] as const;

export function rememberReturnFocus(selector: string): void {
  returnTo = selector;
}

function afterRender(run: () => void): void {
  requestAnimationFrame(() => requestAnimationFrame(run));
}

type Selectors = readonly (string | null | undefined)[];

/** Where focus lands in an open details panel, best first. Phones hide the panel's own title. */
export const INSPECTOR_TARGETS = [
  "#inspector-title",
  'aside [role="tab"][aria-selected="true"]',
  "aside [data-reader-root]",
  '[data-sheet-tab="panel"]',
] as const;

/** The first match that can take focus, passing over any hidden at this width or folded away. */
export function firstFocusable(selectors: Selectors): HTMLElement | null {
  for (const selector of selectors) {
    if (!selector) continue;
    for (const element of document.querySelectorAll<HTMLElement>(selector)) {
      if (element.checkVisibility({ visibilityProperty: true }) && !element.closest("[inert]")) {
        return element;
      }
    }
  }
  return null;
}

/**
 * Puts focus back where the owner was before the details panel opened, unless the map, Chat or a
 * control they have moved to since still holds it. `origin` had focus as the panel closed.
 */
function restoreFocus(origin: Element | null, fallbackNodeId: string | null): void {
  const wanted = returnTo;
  returnTo = null;
  afterRender(() => {
    if (useUi.getState().selectedId !== null) return;
    const active = document.activeElement;
    const focused =
      active !== null && active !== document.body && active !== document.documentElement;
    if (focused && (active !== origin || !active.closest("aside"))) return;
    focusFirstNow([
      wanted,
      fallbackNodeId ? cardSelector(fallbackNodeId) : null,
      '[data-sheet-tab="panel"]',
      "#findings-title",
    ]);
  });
}

/** Scrolls the nearest horizontally scrollable ancestor (such as the tab strip) so `element` fits cleanly. */
function revealHorizontally(element: HTMLElement): void {
  let parent = element.parentElement;
  while (parent && parent !== document.body) {
    if (parent.scrollWidth > parent.clientWidth + 1) {
      const overflowX = getComputedStyle(parent).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") {
        const box = parent.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        const pad = 8;
        if (rect.left < box.left + pad) {
          parent.scrollLeft -= box.left + pad - rect.left;
        } else if (rect.right > box.right - pad) {
          const need = rect.right - (box.right - pad);
          const maxShift = Math.max(0, rect.left - (box.left + pad));
          parent.scrollLeft += Math.min(need, maxShift);
        }
        return;
      }
    }
    parent = parent.parentElement;
  }
}

/** Sum of active CSS translateY offsets (such as a FLIP glide) on `element` and its ancestors inside `scroller`. */
function activeTranslateY(scroller: HTMLElement, element: HTMLElement): number {
  let offset = 0;
  let current: HTMLElement | null = element;
  while (current && current !== scroller) {
    const { transform } = getComputedStyle(current);
    if (transform && transform !== "none") {
      offset += new DOMMatrix(transform).m42;
    }
    current = current.parentElement;
  }
  return offset;
}

/** Where `element` sits once any slide it is part of, such as the panel's entrance, has ended. */
function settledSpan(scroller: HTMLElement, element: HTMLElement): { top: number; bottom: number } {
  const rect = element.getBoundingClientRect();
  const slide = activeTranslateY(scroller, element);
  return { top: rect.top - slide, bottom: rect.bottom - slide };
}

/** Where the sticky bars at the top of `scroller` end now, or null for a target inside one. */
function stickyBottom(scroller: HTMLElement, target: Element): number | null {
  let covered = scroller.getBoundingClientRect().top;
  for (const bar of scroller.querySelectorAll<HTMLElement>("[data-sticky]")) {
    if (bar.contains(target)) return null;
    if (getComputedStyle(bar).position !== "sticky") continue;
    const { top, bottom } = settledSpan(scroller, bar);
    if (top <= covered + 1 && bottom > covered) covered = bottom;
  }
  return covered;
}

/** Where the sticky bars end once the text has scrolled far enough to pin them. */
function pinnedBottom(scroller: HTMLElement): number {
  let height = 0;
  for (const bar of scroller.querySelectorAll<HTMLElement>("[data-sticky]")) {
    if (getComputedStyle(bar).position !== "sticky") continue;
    height = Math.max(height, bar.getBoundingClientRect().height);
  }
  return scroller.getBoundingClientRect().top + height;
}

/** The line the last jump put in place, kept there until `release`. */
let held: { line: HTMLElement; release: () => void } | null = null;

/**
 * Scrolls by `delta` now, and again whenever the panel or its sticky bars change size: a phone's
 * sheet is still growing as something opens in it. Ends when the owner scrolls or jumps elsewhere.
 */
function holdInPlace(scroller: HTMLElement, line: HTMLElement, delta: () => number): void {
  held?.release();
  let placed = { top: 0, width: 0 };
  const place = () => {
    scroller.scrollTop += delta();
    placed = { top: scroller.scrollTop, width: scroller.clientWidth };
  };
  const observer = new ResizeObserver(() => {
    if (line.isConnected) place();
    else release();
  });
  const onScroll = () => {
    // At a new width the text reflows and scrolls by itself, and the observer then puts it back.
    const reflowed = scroller.clientWidth !== placed.width;
    if (!reflowed && Math.abs(scroller.scrollTop - placed.top) > 1) release();
  };
  const release = () => {
    observer.disconnect();
    scroller.removeEventListener("scroll", onScroll);
    held = null;
  };
  place();
  observer.observe(scroller);
  for (const bar of scroller.querySelectorAll("[data-sticky]")) observer.observe(bar);
  const fold = line.closest(".fold");
  if (fold) observer.observe(fold);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  held = { line, release };
}

/**
 * Scrolls `target` out from under the sticky bars (`[data-sticky]`) at the top of `scroller`.
 * The bars grow with text size, so a fixed scroll margin cannot cover them.
 */
export function revealBelowSticky(scroller: HTMLElement, target: HTMLElement): void {
  revealHorizontally(target);
  // The reader wrapper spans the whole file; aligning its top would jump scrolled text back to the start.
  if (target.hasAttribute("data-reader-root")) return;
  // Word-highlighted search targets are positioned directly on their primary phrase by useSearchHighlight.
  if (
    target.getAttribute("aria-current") === "location" &&
    target.getAttribute("data-line-mark") === "words"
  ) {
    return;
  }
  const covered = stickyBottom(scroller, target);
  if (covered === null) return;
  const inner = target.querySelector<HTMLElement>('[data-marked-line="true"]');
  const subject = inner ?? target;
  // The jump already put this line, with any finding note above it, where it belongs.
  if (held?.line === subject) return;
  const { top, bottom } = settledSpan(scroller, subject);
  const box = scroller.getBoundingClientRect();
  // Tall located blocks (e.g. frontmatter or long code) are already positioned on their match; do not yank them back to their top.
  if (
    target.getAttribute("aria-current") === "location" &&
    !inner &&
    bottom - top > (box.bottom - covered) * 0.6
  ) {
    return;
  }
  const above = top - (covered + 4);
  const below = bottom - (box.bottom - 24);
  const delta = above < 0 ? above : Math.min(Math.max(0, below), above);
  if (delta === 0) return;
  held?.release();
  scroller.scrollTop += delta;
}

/** Where a line jump lands: the upper quarter of the reading area below the sticky bar's end at `covered`. */
function landingLine(scroller: HTMLElement, covered: number): number {
  const visible = Math.max(0, scroller.getBoundingClientRect().bottom - covered);
  return covered + Math.min(132, Math.round(visible * 0.22));
}

/** How far to scroll for a jump to land on a finding note with its line below, or on the line alone. */
function jumpDelta(scroller: HTMLElement, line: HTMLElement, note: HTMLElement | null): number {
  const covered = pinnedBottom(scroller);
  const lineAt = settledSpan(scroller, line);
  if (note) {
    const noteAt = settledSpan(scroller, note);
    const delta = noteAt.top - (covered + 12);
    const onScreen = lineAt.top - delta < scroller.getBoundingClientRect().bottom - 24;
    // Right under a large note in a short panel, the line may start just below the fold. One deep
    // in a long block would be lost there, so the jump lands on it instead.
    const near = lineAt.top - noteAt.bottom < noteAt.bottom - noteAt.top;
    if (onScreen || near) return delta;
  }
  return lineAt.top - landingLine(scroller, covered);
}

/** Scrolls a line jump to where jumps land, with the finding note above it clear of the sticky bar too. */
export function scrollIntoReadingView(
  scroller: HTMLElement,
  line: HTMLElement,
  note: HTMLElement | null = null,
): void {
  holdInPlace(scroller, line, () => jumpDelta(scroller, line, note));
}

/**
 * Which of `headings`, in page order, the text on screen belongs to: the last one at or above
 * where a jump lands, or -1. A heading just jumped to near the end of a file cannot scroll that
 * high, so the marked one counts wherever it is on screen.
 */
export function headingInView(headings: readonly Element[]): number {
  const first = headings[0];
  const scroller = first?.closest("aside");
  const covered = first && scroller ? stickyBottom(scroller, first) : null;
  if (!scroller || covered === null) return -1;
  const line = landingLine(scroller, covered);
  const tops = headings.map((heading) => heading.getBoundingClientRect().top);
  const marked = headings.findIndex((heading) => heading.matches('[aria-current="location"]'));
  const markedTop = tops[marked];
  if (
    markedTop !== undefined &&
    markedTop > line &&
    markedTop < scroller.getBoundingClientRect().bottom
  ) {
    return marked;
  }
  return tops.findLastIndex((top) => top <= line + 1);
}

/** Moves focus through the buttons of a list with the arrow keys, Home and End, round its ends. */
export function moveByArrowKeys(event: KeyboardEvent<HTMLElement>, list: HTMLElement | null): void {
  const rows = [...(list?.querySelectorAll<HTMLElement>("button") ?? [])];
  const at = rows.indexOf(event.currentTarget);
  let next: number;
  if (event.key === "ArrowDown") next = at + 1;
  else if (event.key === "ArrowUp") next = at - 1;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = -1;
  else return;
  event.preventDefault();
  rows.at(next % rows.length)?.focus();
}

/** Scrolls `scroller` vertically only when `range` in `target` falls outside the visible area below sticky bars. */
export function revealRangeInReadingView(
  scroller: HTMLElement,
  target: HTMLElement,
  range: Range,
): void {
  const delta = () => {
    const rect = range.getBoundingClientRect();
    const covered = stickyBottom(scroller, target);
    if (covered === null || rect.height === 0) return 0;
    const box = scroller.getBoundingClientRect();
    if (rect.top >= covered + 12 && rect.bottom <= box.bottom - 16) return 0;
    const visible = Math.max(0, box.bottom - covered);
    const fitGap = Math.max(12, Math.floor(visible - rect.height - 16));
    const contextGap = Math.min(120, Math.round(visible * 0.22), fitGap);
    return rect.top - (covered + contextGap);
  };
  if (delta() !== 0) holdInPlace(scroller, target, delta);
}

interface PendingAtlasFocus {
  selectors: Selectors;
  ready: (atlas: Atlas) => boolean;
}

let committedAtlas: Atlas | null = null;
let pendingAtlasFocus: PendingAtlasFocus | null = null;

/** Drops any queued post-atlas focus (for instance, when the owner clicks elsewhere). */
export function clearPendingAtlasFocus(): void {
  pendingAtlasFocus = null;
}

/** Focuses the first match that can take focus immediately, keeping sticky bars clear. */
function focusFirstNow(selectors: Selectors): boolean {
  const element = firstFocusable(selectors);
  if (!element) return false;
  element.focus({ preventScroll: true });
  revealHorizontally(element);
  const aside = element.closest("aside");
  if (aside) revealBelowSticky(aside, element);
  return true;
}

/**
 * Focuses the first matching selector once React has committed an atlas satisfying `ready`.
 * Avoids focusing pre-update DOM when TanStack Query's scheduled update commits after rAF.
 */
export function focusAfterAtlas(selectors: Selectors, ready: (atlas: Atlas) => boolean): void {
  if (useUi.getState().paletteOpen) {
    pendingAtlasFocus = null;
    return;
  }
  if (committedAtlas && ready(committedAtlas)) {
    pendingAtlasFocus = null;
    focusFirstNow(selectors);
    return;
  }
  pendingAtlasFocus = { selectors, ready };
}

/** Runs any queued post-atlas focus whose condition holds for the atlas React just committed. */
export function onAtlasCommitted(atlas: Atlas | null): boolean {
  committedAtlas = atlas;
  if (!atlas || !pendingAtlasFocus || !pendingAtlasFocus.ready(atlas)) return false;
  const { selectors } = pendingAtlasFocus;
  pendingAtlasFocus = null;
  if (useUi.getState().paletteOpen) return true;
  return focusFirstNow(selectors);
}

/** Focuses the first match that can take focus once the next render has put it on the page, keeping sticky bars clear. */
export function focusFirstSoon(selectors: Selectors): void {
  afterRender(() => {
    if (useUi.getState().paletteOpen || document.querySelector('[role="dialog"]:not(.toast)')) {
      return;
    }
    focusFirstNow(selectors);
  });
}

/** Focuses an element once the next render has put it on the page. */
export function focusSoon(selector: string): void {
  focusFirstSoon([selector]);
}

/**
 * Closes the details panel and puts focus back where the owner came from. Closed from the map or
 * from Chat, focus is not lost, so it stays there.
 */
export function closeDetails(): void {
  clearPendingAtlasFocus();
  inspectorFocusToken += 1;
  const { selectedId, select } = useUi.getState();
  const origin = document.activeElement;
  select(null);
  restoreFocus(origin, selectedId);
}

function isUnobstructedInAside(aside: HTMLElement, element: HTMLElement): boolean {
  const box = aside.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const { top, bottom } = settledSpan(aside, element);
  return top >= (stickyBottom(aside, element) ?? box.top) - 1 && bottom <= box.bottom + 1;
}

function isStickyControlVisible(aside: HTMLElement, element: HTMLElement): boolean {
  const bar = element.closest<HTMLElement>("[data-sticky]");
  if (!bar || getComputedStyle(bar).position !== "sticky") return false;
  return isUnobstructedInAside(aside, element);
}

let inspectorFocusToken = 0;

/** Moves focus into the details panel once it has rendered, keeping a restored scroll position intact. */
export function focusInspector(options?: { preserveScroll?: boolean }): void {
  const token = ++inspectorFocusToken;
  const origin = document.activeElement;
  const restoredHref = options?.preserveScroll ? consumeRestoredFocusHref() : null;
  const land = (waited: boolean) => {
    if (token !== inspectorFocusToken) return;
    if (useUi.getState().paletteOpen || useUi.getState().selectedId === null) return;
    // The summary stays on screen, busy, until the code that draws the details loads. Focus the
    // owner has moved elsewhere by then stays there.
    if (document.querySelector('aside[aria-busy="true"]')) {
      requestAnimationFrame(() => land(document.activeElement !== origin));
      return;
    }
    const current = document.activeElement;
    // The last file stays on screen, busy, until the next one loads, and focus inside it goes with it.
    if (current?.closest('[data-reader-root][aria-busy="true"]')) {
      requestAnimationFrame(() => land(true));
      return;
    }
    if (waited && current !== document.body) return;
    if (options?.preserveScroll) {
      const aside = document.querySelector<HTMLElement>("aside");
      if (aside && aside.scrollTop > 0) {
        if (
          current instanceof HTMLElement &&
          current.matches('[aria-current="location"]') &&
          aside.contains(current)
        ) {
          return;
        }
        if (current instanceof HTMLElement && isStickyControlVisible(aside, current)) {
          return;
        }
        const stickyCandidates = aside.querySelectorAll<HTMLElement>(
          '[data-sticky] [data-file-switcher], [data-sticky] [role="tab"][aria-selected="true"]',
        );
        for (const candidate of stickyCandidates) {
          if (isStickyControlVisible(aside, candidate)) {
            candidate.focus({ preventScroll: true });
            revealHorizontally(candidate);
            return;
          }
        }
        // When the bar scrolled away (`data-loose`), restore focus to the originating link if visible.
        if (restoredHref) {
          const originLink = aside.querySelector<HTMLElement>(
            `a[href="${CSS.escape(restoredHref)}"]`,
          );
          if (originLink && isUnobstructedInAside(aside, originLink)) {
            originLink.focus({ preventScroll: true });
            return;
          }
        }
        const reader = aside.querySelector<HTMLElement>("[data-reader-root]");
        if (reader) {
          for (const interactive of reader.querySelectorAll<HTMLElement>(
            "a[href], button:not(:disabled)",
          )) {
            if (isUnobstructedInAside(aside, interactive)) {
              interactive.focus({ preventScroll: true });
              return;
            }
          }
          reader.focus({ preventScroll: true });
          return;
        }
        aside.focus({ preventScroll: true });
        return;
      }
    }
    // Something inside the panel, such as a marked source line, may already have taken focus.
    if (current && current !== document.body && current.closest("aside")) return;
    firstFocusable([...INSPECTOR_TARGETS, "aside"])?.focus({ preventScroll: true });
  };
  afterRender(() => land(false));
}
