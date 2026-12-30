import {
  cloneElement,
  useCallback,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { DUR_MID, DUR_SLOW } from "../utils/motion.ts";

export type ScrollAxis = "y" | "x" | "both";
export type ScrollFade = "auto" | "bottom" | "none";
export type ScrollFadeBg = "canvas" | "surface" | "elevated";

const EDGE_THRESHOLD = 2;
const MIN_THUMB_SIZE = 16;
const TRACK_PADDING = 4;
const CORNER_SIZE = 10;
const HIDE_DELAY_MS = DUR_SLOW * 3;
const USER_SCROLL_IDLE_MS = DUR_MID;

const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

const VIEWPORT_OVERFLOW: Record<ScrollAxis, CSSProperties> = {
  y: { overflowX: "hidden", overflowY: "auto" },
  x: { overflowX: "auto", overflowY: "hidden" },
  both: { overflowX: "auto", overflowY: "auto" },
};

interface ViewportRenderProps {
  ref?: Ref<HTMLElement>;
  className?: string;
  style?: CSSProperties;
  tabIndex?: number;
}

interface AxisTrack {
  vertical: boolean;
  bar: HTMLElement | null;
  thumb: HTMLElement | null;
  startAttr: string;
  endAttr: string;
  hideTimer: ReturnType<typeof setTimeout> | undefined;
  dragging: boolean;
  canScroll: boolean;
  ovStart: boolean;
  ovEnd: boolean;
  thumbSize: number;
  thumbPos: number;
}

function assignRef<T>(ref: Ref<T> | undefined, node: T): (() => void) | undefined {
  if (!ref) return undefined;
  if (typeof ref === "function") {
    const cleanup = ref(node);
    return typeof cleanup === "function"
      ? cleanup
      : () => {
          ref(null);
        };
  }
  ref.current = node;
  return () => {
    ref.current = null;
  };
}

/**
 * Toggles `data-overflow-x-start` and `data-overflow-x-end` for horizontal scrollers outside
 * ScrollBox (such as the inspector tab strip), matching ScrollBox's edge threshold.
 */
export function trackHorizontalOverflow(element: HTMLElement | null): (() => void) | undefined {
  if (!element) return undefined;
  const update = () => {
    const max = element.scrollWidth - element.clientWidth;
    element.toggleAttribute(
      "data-overflow-x-start",
      max > EDGE_THRESHOLD && element.scrollLeft > EDGE_THRESHOLD,
    );
    element.toggleAttribute(
      "data-overflow-x-end",
      max > EDGE_THRESHOLD && max - element.scrollLeft > EDGE_THRESHOLD,
    );
  };
  update();
  element.addEventListener("scroll", update, { passive: true });
  const resizeObserver = new ResizeObserver(update);
  resizeObserver.observe(element);
  const mutationObserver = new MutationObserver(update);
  mutationObserver.observe(element, { childList: true, subtree: true, characterData: true });
  return () => {
    element.removeEventListener("scroll", update);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
  };
}

function makeTrack(root: HTMLDivElement, vertical: boolean): AxisTrack {
  const orientation = vertical ? "vertical" : "horizontal";
  const bar = root.querySelector<HTMLElement>(
    `:scope > .scroll-bar[data-orientation="${orientation}"]`,
  );
  const thumb = bar?.firstElementChild instanceof HTMLElement ? bar.firstElementChild : null;
  return {
    vertical,
    bar,
    thumb,
    startAttr: vertical ? "data-overflow-y-start" : "data-overflow-x-start",
    endAttr: vertical ? "data-overflow-y-end" : "data-overflow-x-end",
    hideTimer: undefined,
    dragging: false,
    canScroll: false,
    ovStart: false,
    ovEnd: false,
    thumbSize: -1,
    thumbPos: -1,
  };
}

function attachScrollBox(
  root: HTMLDivElement,
  showY: boolean,
  showX: boolean,
  manageTabIndex: boolean,
): (() => void) | undefined {
  const viewport = root.firstElementChild;
  if (!(viewport instanceof HTMLElement)) return undefined;
  const content = viewport.firstElementChild;
  const trackY = showY ? makeTrack(root, true) : null;
  const trackX = showX ? makeTrack(root, false) : null;

  let rafId = 0;
  let synced = false;
  let userScroll = false;
  let userScrollTimer: ReturnType<typeof setTimeout> | undefined;
  let lastScrollTop = 0;
  let lastScrollLeft = 0;
  let corner = false;
  let prevTabIndex: "0" | "-1" | "" | null = null;

  const markUserScroll = () => {
    userScroll = true;
    clearTimeout(userScrollTimer);
    userScrollTimer = setTimeout(() => {
      userScroll = false;
    }, USER_SCROLL_IDLE_MS);
  };

  const revealTrack = (track: AxisTrack | null, keepOpen = false) => {
    const bar = track?.bar;
    if (!track || !bar) return;
    bar.setAttribute("data-scrolling", "");
    clearTimeout(track.hideTimer);
    if (!keepOpen && !track.dragging) {
      track.hideTimer = setTimeout(() => {
        bar.removeAttribute("data-scrolling");
      }, HIDE_DELAY_MS);
    }
  };

  const writeTrack = (
    track: AxisTrack,
    client: number,
    scroll: number,
    offset: number,
    rootLen: number,
    hasCorner: boolean,
  ) => {
    const max = Math.max(0, scroll - client);
    const nextCan = client > 0 && max > 1;
    const clamped = Math.min(max, Math.max(0, offset));
    const nextStart = max > EDGE_THRESHOLD && clamped > EDGE_THRESHOLD;
    const nextEnd = max > EDGE_THRESHOLD && max - clamped > EDGE_THRESHOLD;

    if (nextStart !== track.ovStart) {
      track.ovStart = nextStart;
      root.toggleAttribute(track.startAttr, nextStart);
    }
    if (nextEnd !== track.ovEnd) {
      track.ovEnd = nextEnd;
      root.toggleAttribute(track.endAttr, nextEnd);
    }
    if (!track.bar || !track.thumb) return;
    if (nextCan !== track.canScroll) {
      track.canScroll = nextCan;
      track.bar.hidden = !nextCan;
      if (!nextCan) {
        clearTimeout(track.hideTimer);
        track.bar.removeAttribute("data-scrolling");
      }
    }
    if (!nextCan) return;
    const len = Math.max(0, rootLen - (hasCorner ? CORNER_SIZE : 0) - TRACK_PADDING);
    const size = Math.min(len, Math.max(MIN_THUMB_SIZE, Math.round((len * client) / scroll)));
    const maxOffset = Math.max(0, len - size);
    const pos = max > 0 ? Math.round((clamped / max) * maxOffset * 2) / 2 : 0;
    if (size !== track.thumbSize) {
      track.thumbSize = size;
      if (track.vertical) track.thumb.style.height = `${size}px`;
      else track.thumb.style.width = `${size}px`;
    }
    if (pos !== track.thumbPos) {
      track.thumbPos = pos;
      track.thumb.style.transform = track.vertical
        ? `translate3d(0,${pos}px,0)`
        : `translate3d(${pos}px,0,0)`;
    }
  };

  const sync = () => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    synced = true;
    // Batch all layout reads before any DOM writes to avoid forced reflows.
    const ch = viewport.clientHeight;
    const sh = viewport.scrollHeight;
    const st = viewport.scrollTop;
    const cw = viewport.clientWidth;
    const sw = viewport.scrollWidth;
    const sl = viewport.scrollLeft;
    const rootH = root.clientHeight;
    const rootW = root.clientWidth;
    lastScrollTop = st;
    lastScrollLeft = sl;

    const nextCanY = showY && ch > 0 && sh - ch > 1;
    const nextCanX = showX && cw > 0 && sw - cw > 1;
    const nextCorner = nextCanY && nextCanX;
    if (nextCorner !== corner) {
      corner = nextCorner;
      root.toggleAttribute("data-scroll-corner", nextCorner);
    }
    if (trackY) writeTrack(trackY, ch, sh, st, rootH, nextCorner);
    if (trackX) writeTrack(trackX, cw, sw, sl, rootW, nextCorner);
    if (manageTabIndex) {
      const want: "0" | "-1" | "" =
        nextCanY || nextCanX
          ? "0"
          : viewport.getAttribute("aria-current") === "location"
            ? "-1"
            : "";
      if (want !== prevTabIndex) {
        prevTabIndex = want;
        if (want === "") viewport.removeAttribute("tabindex");
        else viewport.setAttribute("tabindex", want);
      }
    }
  };

  const scheduleSync = () => {
    if (rafId === 0) rafId = requestAnimationFrame(sync);
  };

  const onScroll = () => {
    const dy = viewport.scrollTop - lastScrollTop;
    const dx = viewport.scrollLeft - lastScrollLeft;
    lastScrollTop = viewport.scrollTop;
    lastScrollLeft = viewport.scrollLeft;
    if (userScroll) {
      if (dy !== 0) revealTrack(trackY);
      if (dx !== 0) revealTrack(trackX);
      markUserScroll();
    }
    scheduleSync();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (SCROLL_KEYS.has(event.key)) markUserScroll();
  };

  const onViewportPointerMove = (event: PointerEvent) => {
    if (event.buttons !== 0) markUserScroll();
  };

  const bindTrack = (track: AxisTrack) => {
    const { bar, thumb, vertical } = track;
    if (!bar || !thumb) return undefined;
    let drag: { pointerId: number; startClient: number; startScroll: number } | null = null;

    const metrics = () => {
      const len = Math.max(
        0,
        (vertical ? root.clientHeight : root.clientWidth) -
          (corner ? CORNER_SIZE : 0) -
          TRACK_PADDING,
      );
      const client = vertical ? viewport.clientHeight : viewport.clientWidth;
      const scroll = vertical ? viewport.scrollHeight : viewport.scrollWidth;
      const maxScroll = Math.max(0, scroll - client);
      const thumbSize =
        scroll > 0
          ? Math.min(len, Math.max(MIN_THUMB_SIZE, Math.round((len * client) / scroll)))
          : 0;
      return { thumbSize, maxOffset: Math.max(0, len - thumbSize), maxScroll };
    };

    const endDrag = (pointerId: number) => {
      if (!drag || drag.pointerId !== pointerId) return;
      drag = null;
      track.dragging = false;
      bar.removeAttribute("data-dragging");
      clearTimeout(track.hideTimer);
      bar.removeAttribute("data-scrolling");
      if (bar.hasPointerCapture(pointerId)) bar.releasePointerCapture(pointerId);
    };

    const onMouseDown = (event: MouseEvent) => {
      event.preventDefault();
    };

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      const delta = vertical ? event.deltaY : event.deltaX;
      if (delta === 0) return;
      const max = vertical
        ? viewport.scrollHeight - viewport.clientHeight
        : viewport.scrollWidth - viewport.clientWidth;
      const cur = vertical ? viewport.scrollTop : viewport.scrollLeft;
      if ((cur <= 0 && delta < 0) || (cur >= max && delta > 0)) return;
      event.preventDefault();
      markUserScroll();
      const next = Math.min(max, Math.max(0, cur + delta));
      if (vertical) viewport.scrollTop = next;
      else viewport.scrollLeft = next;
      revealTrack(track);
      scheduleSync();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || (drag && bar.hasPointerCapture(drag.pointerId))) return;
      const { thumbSize, maxOffset, maxScroll } = metrics();
      if (maxOffset <= 0 || maxScroll <= 0) return;
      if (!(event.target instanceof Node) || !thumb.contains(event.target)) {
        const rect = bar.getBoundingClientRect();
        const clickPos =
          (vertical ? event.clientY - rect.top : event.clientX - rect.left) -
          TRACK_PADDING / 2 -
          thumbSize / 2;
        const ratio = Math.min(1, Math.max(0, clickPos / maxOffset));
        if (vertical) viewport.scrollTop = ratio * maxScroll;
        else viewport.scrollLeft = ratio * maxScroll;
      }
      drag = {
        pointerId: event.pointerId,
        startClient: vertical ? event.clientY : event.clientX,
        startScroll: vertical ? viewport.scrollTop : viewport.scrollLeft,
      };
      track.dragging = true;
      bar.setAttribute("data-dragging", "");
      revealTrack(track, true);
      bar.setPointerCapture(event.pointerId);
      sync();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if ((event.buttons & 1) === 0) {
        endDrag(event.pointerId);
        return;
      }
      const { maxOffset, maxScroll } = metrics();
      if (maxOffset <= 0 || maxScroll <= 0) return;
      const delta = (vertical ? event.clientY : event.clientX) - drag.startClient;
      const next = Math.min(
        maxScroll,
        Math.max(0, drag.startScroll + (delta / maxOffset) * maxScroll),
      );
      if (vertical) viewport.scrollTop = next;
      else viewport.scrollLeft = next;
      event.preventDefault();
      scheduleSync();
    };

    const onPointerEnd = (event: PointerEvent) => {
      endDrag(event.pointerId);
    };

    bar.addEventListener("mousedown", onMouseDown);
    bar.addEventListener("wheel", onWheel, { passive: false });
    bar.addEventListener("pointerdown", onPointerDown);
    bar.addEventListener("pointermove", onPointerMove);
    bar.addEventListener("pointerup", onPointerEnd);
    bar.addEventListener("pointercancel", onPointerEnd);
    bar.addEventListener("lostpointercapture", onPointerEnd);

    return () => {
      if (drag) endDrag(drag.pointerId);
      bar.removeEventListener("mousedown", onMouseDown);
      bar.removeEventListener("wheel", onWheel);
      bar.removeEventListener("pointerdown", onPointerDown);
      bar.removeEventListener("pointermove", onPointerMove);
      bar.removeEventListener("pointerup", onPointerEnd);
      bar.removeEventListener("pointercancel", onPointerEnd);
      bar.removeEventListener("lostpointercapture", onPointerEnd);
    };
  };

  viewport.addEventListener("scroll", onScroll, { passive: true });
  viewport.addEventListener("wheel", markUserScroll, { passive: true });
  viewport.addEventListener("touchstart", markUserScroll, { passive: true });
  viewport.addEventListener("touchmove", markUserScroll, { passive: true });
  viewport.addEventListener("pointermove", onViewportPointerMove, { passive: true });
  viewport.addEventListener("keydown", onKeyDown, { passive: true });

  // Run the first measurement synchronously inside ResizeObserver (pre-paint after natural
  // layout) so mount causes zero forced reflow and zero 1-frame fade/thumb flash.
  const resizeObserver = new ResizeObserver(() => {
    if (!synced) sync();
    else scheduleSync();
  });
  resizeObserver.observe(viewport);
  if (content) resizeObserver.observe(content);

  const cleanY = trackY ? bindTrack(trackY) : undefined;
  const cleanX = trackX ? bindTrack(trackX) : undefined;

  return () => {
    cancelAnimationFrame(rafId);
    clearTimeout(userScrollTimer);
    clearTimeout(trackY?.hideTimer);
    clearTimeout(trackX?.hideTimer);
    resizeObserver.disconnect();
    viewport.removeEventListener("scroll", onScroll);
    viewport.removeEventListener("wheel", markUserScroll);
    viewport.removeEventListener("touchstart", markUserScroll);
    viewport.removeEventListener("touchmove", markUserScroll);
    viewport.removeEventListener("pointermove", onViewportPointerMove);
    viewport.removeEventListener("keydown", onKeyDown);
    cleanY?.();
    cleanX?.();
  };
}

/**
 * Native-scroll overlay container with zero layout gutter. Native scrollbars stay hidden while
 * imperative overlay thumbs appear on scroll or track hover and remain draggable, and edge fades
 * toggle only when crossing the overflow threshold without dirtying viewport styles or React state.
 */
export function ScrollBox({
  axis = "y",
  fade = "auto",
  fadeBg = "canvas",
  hidden = false,
  className,
  viewportClassName,
  viewportStyle,
  viewportRef,
  viewportRender,
  viewportTabIndex,
  contentClassName,
  contentStyle,
  children,
}: {
  axis?: ScrollAxis;
  /** Which edges show background-matched scroll fades. Use `"bottom"` when a sticky bar caps the top. */
  fade?: ScrollFade;
  /** Surface token the edge fades blend into. Marked Mermaid/code blocks auto-switch to elevated. */
  fadeBg?: ScrollFadeBg;
  /** Hides the root with `display: none` without conflicting with the flex layout utility. */
  hidden?: boolean;
  /** Classes on the outer scroll root (sizing, max-height, frame border, flex placement). */
  className?: string;
  /** Classes on the scrollable viewport (padding, background, scroll cues). */
  viewportClassName?: string;
  /** Extra inline styles on the scrollable viewport, merged after the axis overflow rules. */
  viewportStyle?: CSSProperties;
  viewportRef?: Ref<HTMLDivElement>;
  /** Custom element for the scrollable viewport, such as `<aside>`, `<pre>` or `<figure>`. */
  viewportRender?: ReactElement;
  /** Explicit tabIndex on the viewport; omit to make it focusable only when scrollable. */
  viewportTabIndex?: number;
  /** Classes on the persistent inner content wrapper. */
  contentClassName?: string;
  contentStyle?: CSSProperties;
  children: ReactNode;
}) {
  const showY = axis === "y" || axis === "both";
  const showX = axis === "x" || axis === "both";
  const fadeTop = fade === "auto" && showY;
  const fadeBottom = (fade === "auto" || fade === "bottom") && showY;
  const fadeX = fade === "auto" && showX;

  const renderEl = viewportRender as ReactElement<ViewportRenderProps> | undefined;
  const renderRef = renderEl?.props.ref;
  const explicitTabIndex = viewportTabIndex ?? renderEl?.props.tabIndex;
  const manageTabIndex = explicitTabIndex === undefined;

  const bindRoot = useCallback(
    (root: HTMLDivElement | null) =>
      root ? attachScrollBox(root, showY, showX, manageTabIndex) : undefined,
    [showY, showX, manageTabIndex],
  );

  const mergedViewportRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return undefined;
      const cleanA = assignRef(viewportRef as Ref<HTMLElement> | undefined, node);
      const cleanB = assignRef(renderRef, node);
      return () => {
        cleanA?.();
        cleanB?.();
      };
    },
    [viewportRef, renderRef],
  );
  const resolvedRef = viewportRef && renderRef ? mergedViewportRef : (viewportRef ?? renderRef);

  const baseViewportClass = viewportClassName
    ? `scroll-viewport max-h-[inherit] min-h-0 w-full flex-auto ${viewportClassName}`
    : "scroll-viewport max-h-[inherit] min-h-0 w-full flex-auto";
  const renderClass = renderEl?.props.className;
  const finalViewportClass = renderClass
    ? `${baseViewportClass} ${renderClass}`
    : baseViewportClass;
  const baseViewportStyle = viewportStyle
    ? { ...VIEWPORT_OVERFLOW[axis], ...viewportStyle }
    : VIEWPORT_OVERFLOW[axis];
  const renderStyle = renderEl?.props.style;
  const finalViewportStyle = renderStyle
    ? { ...baseViewportStyle, ...renderStyle }
    : baseViewportStyle;

  // Expand content to fit-content along horizontal scrollers so ResizeObserver detects width growth,
  // while vertical-only scrollers clamp minWidth to 0 so prose and truncated rows stay inside bounds.
  const mergedContentStyle: CSSProperties =
    axis === "y" ? { minWidth: 0, ...contentStyle } : { minWidth: "fit-content", ...contentStyle };
  // `isolate` scopes nested scrollbars and fades so they never stack above outer sticky bars.
  const rootClassName = hidden
    ? "hidden"
    : className
      ? `scroll-root isolate flex flex-col ${className}`
      : "scroll-root isolate flex flex-col";

  const contentEl = (
    <div
      {...(contentClassName !== undefined ? { className: contentClassName } : {})}
      style={mergedContentStyle}
    >
      {children}
    </div>
  );

  const viewportEl = renderEl ? (
    cloneElement(
      renderEl,
      {
        ...(resolvedRef !== undefined ? { ref: resolvedRef as Ref<HTMLElement> } : {}),
        ...(explicitTabIndex !== undefined ? { tabIndex: explicitTabIndex } : {}),
        className: finalViewportClass,
        style: finalViewportStyle,
      },
      contentEl,
    )
  ) : (
    <div
      {...(resolvedRef !== undefined ? { ref: resolvedRef as Ref<HTMLDivElement> } : {})}
      {...(explicitTabIndex !== undefined ? { tabIndex: explicitTabIndex } : {})}
      className={finalViewportClass}
      style={finalViewportStyle}
    >
      {contentEl}
    </div>
  );

  return (
    <div ref={bindRoot} data-fade-bg={fadeBg} className={rootClassName}>
      {viewportEl}
      {fadeTop ? <span aria-hidden className="scroll-fade" data-fade="top" /> : null}
      {fadeBottom ? <span aria-hidden className="scroll-fade" data-fade="bottom" /> : null}
      {fadeX ? <span aria-hidden className="scroll-fade" data-fade="left" /> : null}
      {fadeX ? <span aria-hidden className="scroll-fade" data-fade="right" /> : null}
      {showY ? (
        <div aria-hidden className="scroll-bar" data-orientation="vertical" hidden>
          <div className="scroll-thumb" />
        </div>
      ) : null}
      {showX ? (
        <div aria-hidden className="scroll-bar" data-orientation="horizontal" hidden>
          <div className="scroll-thumb" />
        </div>
      ) : null}
    </div>
  );
}
