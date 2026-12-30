import { useCallback, useEffect, useRef } from "react";
import { DUR_MID, motionMs } from "../utils/motion.ts";

const BOTTOM_SLOP_PX = 36;
const TURN_TOP_PAD_PX = 12;
/** A prompt taller than this share of the panel gives its place at the top to the reply. */
const TALL_PROMPT_SHARE = 0.4;

type Anchor = "turn" | "bottom";

export interface SavedScroll {
  top: number;
  /** The newest line is in view. */
  pinned: boolean;
  /**
   * What stays in view as content and panel sizes change: the latest turn's opening, or the newest
   * line. Absent once the owner scrolls somewhere else.
   */
  anchor?: Anchor;
}

/** When a new position is saved. A ref runs while React commits, so its save waits for the end. */
type SaveTime = "now" | "after-commit";

/** The scroll position that opens the latest turn, or null while a tall prompt awaits its reply. */
function turnOpening(el: HTMLElement): number | null {
  // Messages are siblings, so the latest turn is found from the end, however long the chat is.
  let prompt = el.querySelector("[data-chat-role]")?.parentElement?.lastElementChild;
  let reply: Element | null = null;
  while (prompt && prompt.getAttribute("data-chat-role") !== "user") {
    reply ??= prompt;
    prompt = prompt.previousElementSibling;
  }
  if (!(prompt instanceof HTMLElement)) return null;
  let opening = prompt;
  if (el.clientHeight > 0 && prompt.offsetHeight > el.clientHeight * TALL_PROMPT_SHARE) {
    // Before its first step or words a reply is only a 1 px note for screen readers.
    if (!(reply instanceof HTMLElement) || reply.offsetHeight <= 1) return null;
    opening = reply;
  }
  // Layout offsets, because a client rect moves with the message's and the panel's entry animation.
  return Math.max(0, opening.offsetTop - el.offsetTop - TURN_TOP_PAD_PX);
}

/** The scroll position that `anchor` asks for at the current sizes. */
function anchorTop(el: HTMLElement, anchor: Anchor): number {
  const bottom = Math.max(0, el.scrollHeight - el.clientHeight);
  const opening = anchor === "turn" ? turnOpening(el) : null;
  return opening === null ? bottom : Math.min(bottom, opening);
}

/** How far the newest line is below the view. */
function distanceToBottom(el: HTMLElement): number {
  return el.scrollHeight - el.clientHeight - el.scrollTop;
}

/**
 * Keeps a scrolling message container at the newest line as messages or tokens arrive, and at the
 * latest turn's opening once a long reply fills the panel. It lets go when the owner scrolls away,
 * tracks async content height changes (expanded folds, panel resizes), starts empty states at
 * scroll 0, and restores position when remounted.
 */
export function useStickToBottom(
  scrollKey: string | number,
  pinNonce: number,
  enabled: boolean,
  streaming: boolean,
  getSaved: () => SavedScroll,
  onSave: (next: SavedScroll) => void,
): {
  viewportRef: (node: HTMLDivElement | null) => (() => void) | undefined;
  jumpToBottom: () => void;
} {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<Anchor | null>("turn");
  /** The view's position and size when last seen or set here, to tell the owner's scrolls apart. */
  const heldRef = useRef({ top: 0, width: 0, height: 0 });
  /** True during a smooth jump, so its intermediate frames do not let go of the newest line. */
  const jumpingRef = useRef(false);
  const observerRef = useRef<ResizeObserver | null>(null);
  const enabledRef = useRef(enabled);
  const streamingRef = useRef(streaming);
  const getSavedRef = useRef(getSaved);
  const onSaveRef = useRef(onSave);
  const lastPinNonceRef = useRef(pinNonce);

  useEffect(() => {
    enabledRef.current = enabled;
    streamingRef.current = streaming;
    getSavedRef.current = getSaved;
    onSaveRef.current = onSave;
  }, [enabled, streaming, getSaved, onSave]);

  const hold = useCallback((el: HTMLDivElement) => {
    heldRef.current = { top: el.scrollTop, width: el.clientWidth, height: el.clientHeight };
  }, []);

  const setScrollTop = useCallback(
    (el: HTMLDivElement, top: number) => {
      jumpingRef.current = false;
      el.scrollTop = top;
      hold(el);
    },
    [hold],
  );

  const saveScroll = useCallback((next: SavedScroll) => {
    const prev = getSavedRef.current();
    if (prev.top !== next.top || prev.pinned !== next.pinned || prev.anchor !== next.anchor) {
      onSaveRef.current(next);
    }
  }, []);

  const saveView = useCallback(
    (el: HTMLDivElement, when: SaveTime) => {
      const save = () => {
        if (elementRef.current !== el || !enabledRef.current || jumpingRef.current) return;
        const anchor = anchorRef.current;
        const pinned = distanceToBottom(el) <= BOTTOM_SLOP_PX;
        saveScroll({ top: el.scrollTop, pinned, ...(anchor ? { anchor } : {}) });
      };
      if (when === "after-commit") queueMicrotask(save);
      else save();
    },
    [saveScroll],
  );

  /** Holds the newest line when it is in view, or the exact place the owner scrolled to. */
  const settle = useCallback(
    (el: HTMLDivElement, when: SaveTime = "now") => {
      const atBottom = distanceToBottom(el) <= BOTTOM_SLOP_PX;
      hold(el);
      anchorRef.current = atBottom ? "bottom" : null;
      saveView(el, when);
    },
    [hold, saveView],
  );

  const keepAnchor = useCallback(
    (el: HTMLDivElement, when: SaveTime = "now") => {
      const anchor = anchorRef.current;
      if (anchor === null) return;
      if (jumpingRef.current) {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
        return;
      }
      setScrollTop(el, anchorTop(el, anchor));
      const atBottom = distanceToBottom(el) <= BOTTOM_SLOP_PX;
      // Once a finished reply fits completely on screen, treat the viewport as settled at the
      // bottom so later window resizes keep the latest message in view instead of drifting up.
      if (atBottom && !streamingRef.current) anchorRef.current = "bottom";
      saveView(el, when);
    },
    [saveView, setScrollTop],
  );

  const viewportRef = useCallback(
    (el: HTMLDivElement | null) => {
      elementRef.current = el;
      if (!el) return undefined;

      if (!enabledRef.current) {
        setScrollTop(el, 0);
        anchorRef.current = "turn";
      } else {
        const { top, anchor } = getSavedRef.current();
        anchorRef.current = anchor ?? null;
        if (anchor) {
          keepAnchor(el, "after-commit");
        } else {
          setScrollTop(el, top);
          settle(el, "after-commit");
        }
      }

      const stopJump = () => {
        if (!jumpingRef.current) return;
        setScrollTop(el, el.scrollTop);
        settle(el);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (
          event.key === "ArrowUp" ||
          event.key === "ArrowDown" ||
          event.key === "PageUp" ||
          event.key === "PageDown" ||
          event.key === "Home" ||
          event.key === "End" ||
          event.key === " "
        ) {
          stopJump();
        }
      };

      const onScroll = () => {
        if (!enabledRef.current) return;
        if (jumpingRef.current) {
          if (distanceToBottom(el) <= BOTTOM_SLOP_PX) {
            jumpingRef.current = false;
            settle(el);
          }
          return;
        }
        const held = heldRef.current;
        if (Math.abs(el.scrollTop - held.top) <= 2) return;
        // A resize makes the browser move the view too, to clamp it or to hold text in place. The
        // owner has scrolled only when the size is the same and the view left its anchor.
        const anchor = anchorRef.current;
        const anchored =
          anchor !== null &&
          (el.clientWidth !== held.width ||
            el.clientHeight !== held.height ||
            Math.abs(el.scrollTop - anchorTop(el, anchor)) <= 2);
        if (anchored) keepAnchor(el);
        else settle(el);
      };
      // ScrollBox draws its scrollbar beside the viewport, so a thumb drag is heard on their parent.
      const root = el.parentElement ?? el;
      el.addEventListener("scroll", onScroll, { passive: true });
      root.addEventListener("wheel", stopJump, { passive: true });
      root.addEventListener("touchstart", stopJump, { passive: true });
      root.addEventListener("pointerdown", stopJump, { passive: true });
      el.addEventListener("keydown", onKeyDown);

      // Follow content height changes (streamed lines, expanded steps folds, errors, panel resizes)
      // while anchored. This runs once a frame, between layout and paint, where positions are known
      // and reading them forces no layout.
      const observer = new ResizeObserver(() => {
        if (!enabledRef.current) {
          if (el.scrollTop !== 0) setScrollTop(el, 0);
        } else if (anchorRef.current !== null) {
          keepAnchor(el);
        } else if (distanceToBottom(el) <= BOTTOM_SLOP_PX) {
          settle(el);
        }
      });
      observerRef.current = observer;
      observer.observe(el);
      // Base UI's persistent ScrollArea.Content wrapper, so it survives empty->message transitions.
      if (el.firstElementChild) observer.observe(el.firstElementChild);

      return () => {
        jumpingRef.current = false;
        observer.disconnect();
        el.removeEventListener("scroll", onScroll);
        root.removeEventListener("wheel", stopJump);
        root.removeEventListener("touchstart", stopJump);
        root.removeEventListener("pointerdown", stopJump);
        el.removeEventListener("keydown", onKeyDown);
        if (elementRef.current === el) elementRef.current = null;
      };
    },
    [keepAnchor, setScrollTop, settle],
  );

  useEffect(() => {
    const el = elementRef.current;
    if (!el || enabled) return;
    setScrollTop(el, 0);
    anchorRef.current = "turn";
    saveScroll({ top: 0, pinned: true, anchor: "turn" });
  }, [enabled, saveScroll, setScrollTop]);

  useEffect(() => {
    if (pinNonce === lastPinNonceRef.current) return;
    lastPinNonceRef.current = pinNonce;
    const el = elementRef.current;
    if (!el || pinNonce === 0) return;
    jumpingRef.current = false;
    anchorRef.current = "turn";
    keepAnchor(el);
  }, [pinNonce, keepAnchor]);

  // A turn can start or end without a change in size. Observing the view anew makes the observer run
  // in this frame all the same, and still only once when a size changes too.
  useEffect(() => {
    const el = elementRef.current;
    const observer = observerRef.current;
    if (!el || !observer || !enabled) return;
    observer.unobserve(el);
    observer.observe(el);
  }, [scrollKey, streaming, enabled]);

  const jumpToBottom = useCallback(() => {
    const el = elementRef.current;
    if (!el) return;
    anchorRef.current = "bottom";
    const bottom = anchorTop(el, "bottom");
    if (motionMs(DUR_MID) > 0 && bottom - el.scrollTop > BOTTOM_SLOP_PX) {
      jumpingRef.current = true;
      el.scrollTo({ top: bottom, behavior: "smooth" });
    } else {
      setScrollTop(el, bottom);
    }
    saveScroll({ top: bottom, pinned: true, anchor: "bottom" });
  }, [saveScroll, setScrollTop]);

  return { viewportRef, jumpToBottom };
}
