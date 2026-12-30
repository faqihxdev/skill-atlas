import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { Maximize2, Unlink, X, ZoomIn, ZoomOut } from "lucide-react";
import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { findHeadingLine } from "../../../shared/markdownHeadings.ts";
import { useLightTheme } from "../hooks/useLightTheme.ts";
import { useSearchHighlight } from "../hooks/useSearchHighlight.ts";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import { copyText } from "../utils/clipboard.ts";
import { scrollIntoReadingView } from "../utils/focus.ts";
import { previewHandlers } from "../utils/mapPreview.ts";
import {
  markBodyLinePlugin,
  resolveMarkdownLine,
  splitFrontmatter,
  type FrontmatterFields,
  type SplitMarkdown,
} from "../utils/markdownLines.ts";
import { DUR_BASE, DUR_MID, DUR_SLOW, motionMs } from "../utils/motion.ts";
import { remarkGfmParse } from "../utils/remarkGfmParse.ts";
import { IconButton } from "./Button.tsx";
import { CodeBlock, CodeSpan, fencedCode } from "./CodeBlock.tsx";
import {
  DIAGRAM_FONT_PX,
  isFlowchart,
  renderMermaid,
  type DiagramLayout,
  type Drawing,
} from "./mermaidRender.ts";
import { isPanelFading } from "./panelFade.ts";
import { ScrollBox } from "./ScrollBox.tsx";
import { Segmented } from "./Segmented.tsx";
import { Tip } from "./Tip.tsx";
import { notify } from "./Toasts.tsx";

/** Smallest effective label size when fitting a wide diagram to the panel before scrolling. */
const DIAGRAM_MIN_FONT_PX = 9.5;
const DIAGRAM_MIN_SCALE = DIAGRAM_MIN_FONT_PX / DIAGRAM_FONT_PX;
const EASE_OUT_SOFT = "cubic-bezier(0.22, 1, 0.36, 1)";

/**
 * The fades `fadeInOnMount` has under way. `getAnimations` knows them too, but even asked about one
 * element it collects every animation on the page, and the cards on the map can have hundreds.
 */
const contentFades = new Map<Element, Animation>();

/** Whether an ancestor is fading in: one of `contentFades`, or the panel, which fades by CSS. */
function insideFade(element: Element): boolean {
  for (const target of contentFades.keys()) {
    if (target !== element && target.contains(element)) return true;
  }
  const panel = element.closest(".panel-in");
  return panel !== null && isPanelFading(panel);
}

/**
 * Fades content that just replaced other content where it stands, over `--dur-base`. An ancestor
 * already fading in carries it instead, and a descendant's fade gives way to this one, because
 * React attaches refs from the inside out and two nested fades would multiply.
 */
export function fadeInOnMount(element: HTMLElement | null): void {
  if (!element) return;
  const ms = motionMs(DUR_BASE);
  if (ms === 0 || insideFade(element)) return;
  for (const [target, running] of contentFades) {
    if (target.isConnected && !element.contains(target)) continue;
    contentFades.delete(target);
    running.cancel();
  }
  const fade = element.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: ms,
    easing: EASE_OUT_SOFT,
    fill: "backwards",
  });
  contentFades.set(element, fade);
  const forget = () => {
    if (contentFades.get(element) === fade) contentFades.delete(element);
  };
  fade.addEventListener("finish", forget);
  fade.addEventListener("cancel", forget);
}

const drawingIds = new WeakMap<Drawing, number>();
let lastDrawingId = 0;

/** A stable number per drawing, so the same drawing kept as a placeholder never fades in again. */
function drawingId(drawing: Drawing): number {
  let id = drawingIds.get(drawing);
  if (id === undefined) {
    lastDrawingId += 1;
    id = lastDrawingId;
    drawingIds.set(drawing, id);
  }
  return id;
}

const DIAGRAM_LAYOUTS = [
  { value: "organic", label: "Organic" },
  { value: "dagre", label: "Flow" },
] as const;

/** Switches a flowchart between the compact organic layout and Mermaid's ranked Dagre layout. */
function LayoutSwitch({
  layout,
  onChange,
}: {
  layout: DiagramLayout;
  onChange: (layout: DiagramLayout) => void;
}) {
  return (
    <Segmented
      label="Diagram layout"
      options={DIAGRAM_LAYOUTS}
      value={layout}
      onChange={onChange}
    />
  );
}

interface DiagramDimensions {
  width: number;
  height: number | null;
}

function diagramDimensions(svg: string): DiagramDimensions | null {
  const viewBox = /viewBox="[^"]*?\s+([\d.]+)\s+([\d.]+)"/.exec(svg);
  const rawWidth = viewBox?.[1] ?? /max-width:\s*([\d.]+)px/.exec(svg)?.[1];
  const rawHeight = viewBox?.[2];
  const width = rawWidth ? Math.ceil(Number(rawWidth)) : null;
  const height = rawHeight ? Math.ceil(Number(rawHeight)) : null;
  if (!width || !Number.isFinite(width)) return null;
  return { width, height: height && Number.isFinite(height) ? height : null };
}

const diagramDimsCache = new WeakMap<Drawing, DiagramDimensions | null>();
const sizedDiagramCache = new WeakMap<Drawing, string>();

function cachedDiagramDimensions(drawing: Drawing): DiagramDimensions | null {
  if (diagramDimsCache.has(drawing)) return diagramDimsCache.get(drawing) ?? null;
  const dims = diagramDimensions(drawing.svg);
  diagramDimsCache.set(drawing, dims);
  return dims;
}

/**
 * Sets CSS custom properties from Mermaid's natural viewBox so the diagram fits the panel while
 * labels stay at or above `DIAGRAM_MIN_FONT_PX`, and scrolls sideways only past that floor.
 */
function sizeDiagramSvg(drawing: Drawing): string {
  const cached = sizedDiagramCache.get(drawing);
  if (cached !== undefined) return cached;
  const { svg } = drawing;
  const dims = cachedDiagramDimensions(drawing);
  if (!dims) {
    sizedDiagramCache.set(drawing, svg);
    return svg;
  }
  const minW = Math.ceil(dims.width * DIAGRAM_MIN_SCALE);
  const ratio = dims.height ? `aspect-ratio:${dims.width}/${dims.height};` : "";
  const styleVar = `--diagram-w:${dims.width}px;--diagram-min-w:${minW}px;${ratio}`;
  const sized = svg.replace(/<svg\b([^>]*)>/, (_match, attrs: string) => {
    const cleaned = attrs
      .replace(/\sstyle="[^"]*"/, "")
      .replace(/\swidth="[^"]*"/, "")
      .replace(/\sheight="[^"]*"/, "");
    return `<svg${cleaned} width="100%" style="${styleVar}">`;
  });
  sizedDiagramCache.set(drawing, sized);
  return sized;
}

/**
 * Draws the lightbox diagram at exactly `scale` times its viewBox, so Fit, the zoom label and the
 * zoom limits all describe the size on screen. Before the canvas is first measured there is no
 * scale yet, and the drawing only shrinks to the canvas.
 */
function sizeLightboxSvg(
  svg: string,
  scale: number | null,
  dims: DiagramDimensions | null,
): string {
  if (!dims) return svg;
  const style =
    scale === null
      ? `display:block;max-width:100%;max-height:100%;width:auto;height:auto;margin:auto;`
      : `display:block;flex-shrink:0;width:${Math.floor(dims.width * scale)}px;${
          dims.height ? `height:${Math.floor(dims.height * scale)}px;` : "height:auto;"
        }max-width:none;max-height:none;margin:auto;`;
  return svg.replace(/<svg\b([^>]*)>/, (_match, attrs: string) => {
    const cleaned = attrs
      .replace(/\sstyle="[^"]*"/, "")
      .replace(/\swidth="[^"]*"/, "")
      .replace(/\sheight="[^"]*"/, "");
    return `<svg${cleaned} style="${style}">`;
  });
}

function syncPannableFigure(figure: HTMLElement): void {
  const pannable = figure.scrollWidth > figure.clientWidth + 1;
  if (pannable) {
    figure.setAttribute("data-pannable", "true");
    figure.tabIndex = 0;
  } else {
    figure.removeAttribute("data-pannable");
    if (figure.getAttribute("aria-current") === "location") figure.tabIndex = -1;
    else figure.removeAttribute("tabindex");
  }
}

function syncLightboxPannable(canvas: HTMLElement): void {
  const pannable =
    canvas.scrollWidth > canvas.clientWidth + 1 || canvas.scrollHeight > canvas.clientHeight + 1;
  if (pannable) {
    canvas.setAttribute("data-pannable", "true");
    canvas.tabIndex = 0;
  } else {
    canvas.removeAttribute("data-pannable");
    canvas.removeAttribute("tabindex");
  }
}

const ZOOM_STEP_FACTOR = 1.25;
/** Wheel travel for one zoom step. A mouse notch passes it at once; a pinch adds up to it. */
const WHEEL_STEP_PX = 40;
/** Fit enlarges a small diagram at most this much, so its labels stay near reading size (about 17 px). */
const MAX_FIT_SCALE = 1.5;
const DEFAULT_ZOOM_LIMITS = { min: 0.4, max: 2.5 };

function zoomLimits(fitScale: number): { min: number; max: number } {
  return {
    min: Math.min(0.4, Math.max(0.1, Math.round(fitScale * 0.5 * 100) / 100)),
    max: Math.max(2.5, Math.round(fitScale * 2 * 100) / 100),
  };
}

/**
 * The scale Fit draws the canvas's diagram at: its padded inner box over the viewBox, capped at
 * `MAX_FIT_SCALE`. It measures the canvas without its scrollbars, so the answer is the same
 * whether or not a zoomed drawing overflows.
 */
function lightboxFitScale(canvas: HTMLElement, dims: DiagramDimensions | null): number | null {
  if (!dims || dims.width <= 0) return null;
  const padHost =
    canvas.firstElementChild instanceof HTMLElement ? canvas.firstElementChild : canvas;
  const style = getComputedStyle(padHost);
  const innerW =
    canvas.offsetWidth -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight);
  const innerH =
    canvas.offsetHeight -
    Number.parseFloat(style.paddingTop) -
    Number.parseFloat(style.paddingBottom);
  if (innerW <= 0) return null;
  const fit = Math.min(
    innerW / dims.width,
    dims.height && innerH > 0 ? innerH / dims.height : MAX_FIT_SCALE,
    MAX_FIT_SCALE,
  );
  return Math.floor(fit * 1000) / 1000;
}

/**
 * Eases a drawing just redrawn at a new size out of the size it had. It starts scaled by old over
 * new about the one origin that puts every point where it was painted a frame ago, so nothing
 * jumps, then settles at its own size.
 */
function easeZoom(svg: SVGSVGElement, before: DOMRect): void {
  const ms = motionMs(DUR_MID);
  const after = svg.getBoundingClientRect();
  if (ms === 0 || after.width <= 0 || after.height <= 0) return;
  const kx = before.width / after.width;
  const ky = before.height / after.height;
  if (Math.abs(1 - kx) < 0.01 || Math.abs(1 - ky) < 0.01) return;
  const originX = (before.left - kx * after.left) / (1 - kx) - after.left;
  const originY = (before.top - ky * after.top) / (1 - ky) - after.top;
  const transformOrigin = `${originX}px ${originY}px`;
  svg.animate(
    [
      { transform: `scale(${kx}, ${ky})`, transformOrigin },
      { transform: "scale(1)", transformOrigin },
    ],
    { duration: ms, easing: EASE_OUT_SOFT },
  );
}

function DiagramLightbox({
  drawing,
  open,
  onOpenChange,
  onOpenChangeComplete,
  layout,
  busy = false,
  onLayoutChange,
}: {
  drawing: Drawing;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenChangeComplete?: ((open: boolean) => void) | undefined;
  layout: DiagramLayout;
  busy?: boolean;
  /** Offered for flowcharts only. */
  onLayoutChange?: ((layout: DiagramLayout) => void) | undefined;
}) {
  const [zoom, setZoom] = useState<number | null>(null);
  // The scale Fit draws at, measured from the canvas; null until the canvas first lays out.
  const [fitScale, setFitScale] = useState<number | null>(null);
  const [limits, setLimits] = useState(DEFAULT_ZOOM_LIMITS);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // Set once the owner zooms by hand; until then each drawing and canvas size picks Fit or 100%.
  const manualZoomRef = useRef(false);
  // The zoom the last automatic choice set; undefined forces the next choice to apply.
  const autoZoomRef = useRef<number | null | undefined>(undefined);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const wheelTravel = useRef(0);
  const { svg } = drawing;
  const dims = cachedDiagramDimensions(drawing);

  /** Fits the diagram, or opens it at 100% with drag-pan when fitting would shrink its labels below the floor. */
  const chooseZoom = (el: HTMLElement) => {
    syncLightboxPannable(el);
    const fit = lightboxFitScale(el, dims);
    if (fit === null) return;
    setFitScale(fit);
    if (manualZoomRef.current) return;
    const next = zoomLimits(fit);
    setLimits((current) => (current.min === next.min && current.max === next.max ? current : next));
    const nextZoom = fit < DIAGRAM_MIN_SCALE ? 1 : null;
    if (autoZoomRef.current === nextZoom) return;
    autoZoomRef.current = nextZoom;
    setZoom(nextZoom);
    if (nextZoom === 1) {
      requestAnimationFrame(() => {
        if (!el.isConnected) return;
        syncLightboxPannable(el);
        el.scrollLeft = 0;
        el.scrollTop = 0;
      });
    }
  };

  const bindCanvas = (el: HTMLDivElement | null) => {
    canvasRef.current = el;
    if (!el) return undefined;
    chooseZoom(el);
    const resizeObserver = new ResizeObserver(() => chooseZoom(el));
    resizeObserver.observe(el);
    const mutationObserver = new MutationObserver(() => syncLightboxPannable(el));
    mutationObserver.observe(el, { childList: true, subtree: true });
    // React listens for wheels passively, which cannot stop the browser from zooming the page.
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      el.removeEventListener("wheel", onWheel);
    };
  };

  // A new drawing, such as the other layout, is judged afresh before it paints.
  const bindDrawing = (el: HTMLDivElement | null) => {
    if (el && canvasRef.current) chooseZoom(canvasRef.current);
  };

  const changeOpen = (next: boolean) => {
    if (!next) {
      manualZoomRef.current = false;
      autoZoomRef.current = undefined;
      setZoom(null);
      setLimits(DEFAULT_ZOOM_LIMITS);
    }
    onOpenChange(next);
  };

  /**
   * Redraws at `next` and scrolls in the same frame, keeping the point at `anchor`, or else at the
   * canvas centre, where it is, so a zoom never paints the new size first and the new scroll a
   * frame later.
   */
  const applyZoom = (next: number | null, anchor?: { clientX: number; clientY: number }) => {
    manualZoomRef.current = true;
    const el = canvasRef.current;
    const before = el?.querySelector("svg")?.getBoundingClientRect();
    if (!el || !before || before.width <= 0 || before.height <= 0) {
      setZoom(next);
      return;
    }
    const view = el.getBoundingClientRect();
    const x = anchor?.clientX ?? view.left + el.clientLeft + el.clientWidth / 2;
    const y = anchor?.clientY ?? view.top + el.clientTop + el.clientHeight / 2;
    const fx = (x - before.left) / before.width;
    const fy = (y - before.top) / before.height;
    flushSync(() => setZoom(next));
    syncLightboxPannable(el);
    const drawn = el.querySelector("svg");
    if (!drawn) return;
    const placed = drawn.getBoundingClientRect();
    el.scrollLeft += placed.left + fx * placed.width - x;
    el.scrollTop += placed.top + fy * placed.height - y;
    easeZoom(drawn, before);
  };

  const atMin = zoom !== null && zoom <= limits.min + 0.001;
  const atMax = zoom !== null && zoom >= limits.max - 0.001;

  const stepZoom = (direction: 1 | -1, anchor?: { clientX: number; clientY: number }) => {
    if (direction > 0 ? atMax : atMin) return;
    const base = zoom ?? fitScale ?? 1;
    const { min, max } = zoom === null ? zoomLimits(base) : limits;
    if (zoom === null) setLimits({ min, max });
    const raw = direction > 0 ? base * ZOOM_STEP_FACTOR : base / ZOOM_STEP_FACTOR;
    applyZoom(Math.round(Math.min(max, Math.max(min, raw)) * 100) / 100, anchor);
  };

  const toggleFit = () => applyZoom(zoom === null ? 1 : null);

  /** Ctrl or Cmd with the wheel, which is also how a browser reports a pinch on a trackpad. */
  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const turned = wheelTravel.current * event.deltaY < 0;
    wheelTravel.current = (turned ? 0 : wheelTravel.current) + event.deltaY;
    if (Math.abs(wheelTravel.current) < WHEEL_STEP_PX) return;
    wheelTravel.current = 0;
    stepZoom(event.deltaY < 0 ? 1 : -1, event);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "+" || event.key === "=") stepZoom(1);
    else if (event.key === "-" || event.key === "_") stepZoom(-1);
    else if (event.key === "0" || event.key.toLowerCase() === "f") {
      if (!event.repeat) toggleFit();
    } else return;
    event.preventDefault();
  };

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen} onOpenChangeComplete={onOpenChangeComplete}>
      <Dialog.Portal>
        <Dialog.Backdrop className="overlay-backdrop fixed inset-x-0 top-[var(--desktop-titlebar-height,0px)] bottom-0 z-40" />
        <Dialog.Popup
          ref={popupRef}
          tabIndex={-1}
          initialFocus={popupRef}
          aria-label="Diagram full size"
          onKeyDown={onKeyDown}
          className="mermaid-lightbox-dialog overlay-popup @container fixed inset-x-[8px] top-[calc(var(--desktop-titlebar-height,0px)+8px)] bottom-[8px] z-50 flex flex-col overflow-hidden rounded-xl border border-edge bg-canvas shadow-dialog outline-none sm:inset-x-[24px] sm:top-[calc(var(--desktop-titlebar-height,0px)+24px)] sm:bottom-[24px]"
        >
          {/* Insets and padding are in px so large text leaves the drawing most of the window.
              Narrow, the name and Close share the top row and the view controls wrap below them. */}
          <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-hairline px-[10px] py-[6px] sm:px-[16px] sm:py-[8px] @min-[34rem]:flex @min-[34rem]:flex-nowrap">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5 @min-[34rem]:mr-auto">
              <span className="font-display text-[0.9375rem] font-semibold text-ink-primary">
                Diagram
              </span>
              <span className="mermaid-lightbox-pan-hint hidden text-[0.75rem] text-ink-muted">
                Drag to pan
              </span>
            </div>
            <div className="col-span-2 flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 @min-[34rem]:order-2 @min-[34rem]:shrink-0">
              {onLayoutChange ? (
                <div className="max-w-full">
                  <LayoutSwitch
                    layout={layout}
                    onChange={(next) => {
                      if (next === layout) return;
                      // The new layout is fitted like a fresh open once its drawing arrives.
                      manualZoomRef.current = false;
                      autoZoomRef.current = undefined;
                      onLayoutChange(next);
                    }}
                  />
                </div>
              ) : null}
              <div className="flex items-center gap-0.5">
                <IconButton
                  label="Zoom out"
                  keys="−"
                  side="bottom"
                  size="sm"
                  aria-disabled={atMin}
                  onClick={() => stepZoom(-1)}
                >
                  <ZoomOut size={15} aria-hidden />
                </IconButton>
                <Tip
                  label={zoom === null ? "Switch to 100% scale" : "Fit to window"}
                  keys="F"
                  side="bottom"
                >
                  <button
                    type="button"
                    aria-label={
                      zoom === null
                        ? "Zoom: fit to window. Switch to 100%"
                        : `Zoom ${Math.round(zoom * 100)}%. Reset to fit`
                    }
                    className="pressable inline-flex min-h-[min(1.75rem,36px)] min-w-[min(2.5rem,56px)] items-center justify-center rounded-md px-1.5 py-[4px] text-[0.78125rem] leading-none text-ink-secondary tabular-nums hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px] touch:min-w-[56px]"
                    onClick={toggleFit}
                  >
                    {zoom === null ? "Fit" : `${Math.round(zoom * 100)}%`}
                  </button>
                </Tip>
                <IconButton
                  label="Zoom in"
                  keys="+"
                  side="bottom"
                  size="sm"
                  aria-disabled={atMax}
                  onClick={() => stepZoom(1)}
                >
                  <ZoomIn size={15} aria-hidden />
                </IconButton>
              </div>
            </div>
            <IconButton
              label="Close"
              keys="Esc"
              side="left"
              size="sm"
              className="col-start-2 row-start-1 @min-[34rem]:order-3"
              onClick={() => changeOpen(false)}
            >
              <X size={16} aria-hidden />
            </IconButton>
          </div>
          <ScrollBox
            axis="both"
            className="min-h-0 flex-1"
            viewportClassName="mermaid-lightbox"
            contentClassName="flex p-[12px] sm:p-[24px]"
            contentStyle={{ minWidth: "100%", width: "max-content", minHeight: "100%" }}
            viewportRef={bindCanvas}
            viewportRender={
              // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- keyboard and drag panning for zoomed diagrams
              <div
                role="region"
                aria-label="Diagram canvas"
                aria-busy={busy || undefined}
                data-layout={drawing.layout}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  const el = event.currentTarget;
                  if (
                    el.scrollWidth <= el.clientWidth + 1 &&
                    el.scrollHeight <= el.clientHeight + 1
                  ) {
                    return;
                  }
                  el.setPointerCapture(event.pointerId);
                  el.setAttribute("data-dragging", "true");
                  drag.current = {
                    x: event.clientX,
                    y: event.clientY,
                    left: el.scrollLeft,
                    top: el.scrollTop,
                  };
                }}
                onPointerMove={(event) => {
                  const start = drag.current;
                  if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                  event.currentTarget.scrollLeft = start.left - (event.clientX - start.x);
                  event.currentTarget.scrollTop = start.top - (event.clientY - start.y);
                }}
                onPointerUp={(event) => {
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId);
                  }
                  event.currentTarget.removeAttribute("data-dragging");
                  drag.current = null;
                }}
                onPointerCancel={(event) => {
                  event.currentTarget.removeAttribute("data-dragging");
                  drag.current = null;
                }}
              />
            }
          >
            <div
              key={drawingId(drawing)}
              ref={bindDrawing}
              className="contents"
              // Mermaid sanitises its output in strict mode; the source is a local file the user owns.
              dangerouslySetInnerHTML={{ __html: sizeLightboxSvg(svg, zoom ?? fitScale, dims) }}
            />
          </ScrollBox>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Room held for a diagram while it draws, guessed from its source so the page barely moves. */
function placeholderHeight(code: string): number {
  const statements = code.split(/\r?\n/).filter((line) => line.trim() !== "").length - 1;
  return Math.min(320, Math.max(180, 96 + statements * 25));
}

const EMPTY_TERMS: readonly string[] = [];
const NO_FIELDS: FrontmatterFields = [];

function Mermaid({
  code,
  marked = false,
  blockMarked = false,
}: {
  code: string;
  marked?: boolean;
  blockMarked?: boolean;
}) {
  const light = useLightTheme();
  const [expanded, setExpanded] = useState(false);
  const [lightboxMounted, setLightboxMounted] = useState(false);
  const [chosenLayout, setChosenLayout] = useState<DiagramLayout>("organic");
  const pan = useRef<{ x: number; left: number } | null>(null);
  const flowchart = isFlowchart(code);
  const layout: DiagramLayout = flowchart ? chosenLayout : "dagre";

  const diagram = useQuery({
    queryKey: ["mermaid", code, light, layout],
    queryFn: () => renderMermaid(code, light, layout),
    // Its key holds all it is drawn from, so a change on disk never redraws it.
    staleTime: "static",
    // Keep the drawing on screen while another layout or theme of the same diagram renders.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === code ? previous : undefined,
    retry: false,
  });
  const drawing = diagram.data;
  // The figure's height as last laid out, so a new drawing can ease from it.
  const figureHeight = useRef<number | null>(null);
  // Tracks which drawing already ran its entrance fade, so re-renders never replay it.
  const lastAnimatedId = useRef<number | null>(null);
  // Preserves programmatic focus if a marked loading figure turns into a raw-source fallback on error.
  const restoreErrorFocus = useRef(false);

  const bindFigure = (figure: HTMLElement | null) => {
    if (!figure) return undefined;
    const observer = new ResizeObserver(() => {
      syncPannableFigure(figure);
      figureHeight.current = figure.getBoundingClientRect().height;
    });
    observer.observe(figure);
    if (figure.firstElementChild) observer.observe(figure.firstElementChild);
    return () => {
      if (marked && document.activeElement === figure) restoreErrorFocus.current = true;
      observer.disconnect();
    };
  };

  /** A new drawing fades in and eases the frame from the height last painted to its own. */
  const bindDrawing = (el: HTMLDivElement | null) => {
    const figure = el?.parentElement;
    if (!el || !figure || !drawing) return undefined;
    const id = drawingId(drawing);
    if (lastAnimatedId.current === id) return undefined;
    lastAnimatedId.current = id;
    fadeInOnMount(el);
    const from = figureHeight.current;
    if (from === null) return undefined;
    const ms = motionMs(DUR_MID);
    if (ms === 0) return undefined;
    syncPannableFigure(figure);
    const to = figure.getBoundingClientRect().height;
    figureHeight.current = to;
    if (Math.abs(from - to) < 1) return undefined;
    figure.style.overflowY = "hidden";
    const tween = figure.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: ms,
      easing: EASE_OUT_SOFT,
    });
    const settle = () => {
      figure.style.overflowY = "";
    };
    tween.addEventListener("finish", settle);
    tween.addEventListener("cancel", settle);
    return () => tween.cancel();
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const figure = event.currentTarget;
    if (figure.scrollWidth <= figure.clientWidth + 1) return;
    figure.setPointerCapture(event.pointerId);
    figure.setAttribute("data-dragging", "true");
    pan.current = { x: event.clientX, left: figure.scrollLeft };
  };

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const start = pan.current;
    if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.scrollLeft = start.left - (event.clientX - start.x);
  };

  const endPan = (event: PointerEvent<HTMLElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    event.currentTarget.removeAttribute("data-dragging");
    pan.current = null;
  };

  // The source shows only when it cannot be drawn; while drawing, the frame holds a quiet space.
  if (diagram.isError) {
    return (
      <CodeBlock
        code={code}
        language="mermaid"
        fadeBg="surface"
        mark={marked ? (blockMarked ? "true" : "words") : null}
        viewportRef={(pre) => {
          if (pre && restoreErrorFocus.current) {
            restoreErrorFocus.current = false;
            pre.focus({ preventScroll: true });
          }
        }}
      />
    );
  }

  // Reflect the actual drawn layout once settled, so an organic->Dagre fallback shows Flow active.
  const activeLayout = drawing && !diagram.isPlaceholderData ? drawing.layout : layout;
  const busy = !drawing || diagram.isPlaceholderData;
  return (
    <div className="mermaid-wrap @container my-3 overflow-hidden rounded-lg border border-hairline">
      {/* Narrow, the name and Expand share the top row and the view controls wrap below them. */}
      <div
        data-highlight-ignore
        className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b border-hairline bg-surface px-[10px] py-1 text-[0.75rem] text-ink-muted @min-[17.5rem]:flex @min-[17.5rem]:flex-wrap"
      >
        <span>Diagram</span>
        <div className="col-span-2 flex max-w-full min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1 @min-[17.5rem]:ml-auto">
          <span className="mermaid-pan-hint hidden whitespace-nowrap">Drag to pan</span>
          {flowchart ? (
            <div className="max-w-full shrink-0">
              <LayoutSwitch layout={activeLayout} onChange={setChosenLayout} />
            </div>
          ) : null}
        </div>
        <IconButton
          label="Open diagram full size"
          side="left"
          size="sm"
          className="col-start-2 row-start-1"
          aria-disabled={!drawing}
          onClick={() => {
            if (drawing) {
              setLightboxMounted(true);
              setExpanded(true);
            }
          }}
        >
          <Maximize2 size={13} aria-hidden />
        </IconButton>
      </div>
      <ScrollBox
        axis="x"
        viewportClassName="mermaid-figure p-2.5"
        {...(drawing ? {} : { viewportStyle: { height: placeholderHeight(code) } })}
        viewportRender={
          // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- drag-to-pan scrolls wide tall diagrams sideways without needing to reach the bottom scrollbar
          <figure
            ref={bindFigure}
            aria-label="Diagram"
            aria-busy={busy || undefined}
            data-layout={drawing?.layout}
            data-line-mark={marked ? "true" : undefined}
            aria-current={marked ? "location" : undefined}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={endPan}
            onPointerCancel={endPan}
          />
        }
      >
        {drawing ? (
          <div
            key={drawingId(drawing)}
            ref={bindDrawing}
            // Mermaid sanitises its output in strict mode; the source is a local file the user owns.
            dangerouslySetInnerHTML={{ __html: sizeDiagramSvg(drawing) }}
          />
        ) : null}
      </ScrollBox>
      {drawing && (expanded || lightboxMounted) ? (
        <DiagramLightbox
          drawing={drawing}
          open={expanded}
          onOpenChange={setExpanded}
          onOpenChangeComplete={(isOpen) => {
            if (!isOpen) setLightboxMounted(false);
          }}
          layout={activeLayout}
          busy={diagram.isPlaceholderData}
          onLayoutChange={flowchart ? setChosenLayout : undefined}
        />
      ) : null}
    </div>
  );
}

function FrontmatterBlock({
  frontmatter,
  markLine,
  hasSearchTerms,
  onOpenSource,
}: {
  frontmatter: string;
  markLine: number | null;
  hasSearchTerms: boolean;
  onOpenSource?: () => void;
}) {
  const lines = frontmatter.split(/\r?\n/);
  const gutter = String(lines.length).length;
  const marked = markLine !== null;

  return (
    <div
      data-line-mark={marked ? (hasSearchTerms ? "words" : "true") : undefined}
      aria-current={marked ? "location" : undefined}
      tabIndex={marked ? -1 : undefined}
      className="group/fm frontmatter-box mb-5 rounded-lg border border-hairline bg-surface px-3.5 py-2.5 outline-none data-[line-mark=true]:border-control-edge"
    >
      <div
        data-highlight-ignore
        className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[0.78125rem] text-ink-muted"
      >
        <span>{marked ? `Frontmatter, line ${markLine}` : "Frontmatter"}</span>
        {onOpenSource ? (
          <button
            type="button"
            className="pressable shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[0.78125rem] text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px]"
            onClick={onOpenSource}
          >
            Open in source
          </button>
        ) : null}
      </div>
      <div className="font-mono text-[0.78125rem] leading-[1.55] text-ink-secondary">
        {lines.map((line, index) => {
          const number = index + 1;
          const active = number === markLine;
          return (
            <div
              // eslint-disable-next-line react/no-array-index-key -- frontmatter lines are positional and never reorder
              key={index}
              data-marked-line={active ? "true" : undefined}
              className={`flex gap-3 rounded-sm px-1.5 ${
                active
                  ? "group-data-[line-mark=true]/fm:bg-surface-elevated group-data-[line-mark=true]/fm:text-ink-primary"
                  : ""
              }`}
            >
              <span
                aria-hidden
                className="shrink-0 text-right text-ink-muted select-none"
                style={{ width: `${gutter}ch` }}
              >
                {number}
              </span>
              <span className="min-w-0 break-words whitespace-pre-wrap">
                {line === "" ? " " : line}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

type Scalar = string | number | boolean | null | undefined;

function isScalar(value: unknown): value is Scalar {
  return value === null || (typeof value !== "object" && typeof value !== "function");
}

const QUIET_MONO = "font-mono text-[0.8125rem] text-ink-muted";

function FieldValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className={QUIET_MONO}>null</span>;
  if (typeof value === "string") {
    return value === "" ? (
      <span className={QUIET_MONO}>""</span>
    ) : (
      <span className="whitespace-pre-line">{value}</span>
    );
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return <span className="font-mono text-[0.8125rem] text-ink-primary">{String(value)}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className={QUIET_MONO}>[]</span>;
    if (value.every(isScalar)) {
      return (
        <ul className="flex flex-wrap gap-1">
          {value.map((item, at) => (
            <li
              // eslint-disable-next-line react/no-array-index-key -- list items are positional and may repeat
              key={at}
              className="rounded-[4px] border border-edge bg-surface-elevated px-1.5 font-mono text-[0.78125rem] text-ink"
            >
              {item === null || item === undefined ? "null" : item === "" ? '""' : String(item)}
            </li>
          ))}
        </ul>
      );
    }
    return (
      <ol className="flex flex-col divide-y divide-hairline">
        {value.map((item, at) => (
          // eslint-disable-next-line react/no-array-index-key -- list items are positional and may repeat
          <li key={at} className="py-1.5 first:pt-0 last:pb-0">
            <FieldValue value={item} />
          </li>
        ))}
      </ol>
    );
  }
  if (typeof value === "object") {
    const fields = Object.entries(value);
    return fields.length === 0 ? (
      <span className={QUIET_MONO}>{"{}"}</span>
    ) : (
      <FieldList fields={fields} />
    );
  }
  return <span>{String(value)}</span>;
}

function isFieldGroup(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.length > 0 && !value.every(isScalar);
  return Object.keys(value).length > 0;
}

/**
 * Stacks each field's label above its value so long descriptions and hints get the card's full
 * width; nested objects sit indented under their key as in the YAML.
 */
function FieldList({ fields }: { fields: FrontmatterFields }) {
  return (
    <dl className="flex flex-col gap-y-2.5">
      {fields.map(([key, value]) => {
        const group = isFieldGroup(value);
        return (
          <div key={key} className="flex min-w-0 flex-col gap-0.5">
            <dt className="font-mono text-[0.75rem] leading-[1.4] [overflow-wrap:anywhere] text-ink-muted">
              {key}
            </dt>
            <dd
              className={`min-w-0 text-[0.875rem] leading-normal [overflow-wrap:anywhere] text-ink ${group ? "mt-1 border-l border-edge pl-3" : ""}`}
            >
              <FieldValue value={value} />
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** A SKILL.md's frontmatter read as fields, shown above its text in the rendered view. */
function FrontmatterCard({ fields }: { fields: FrontmatterFields }) {
  return (
    <div
      role="group"
      aria-label="Frontmatter"
      data-frontmatter-card
      className="mb-5 rounded-lg border border-hairline bg-surface px-3.5 py-2.5"
    >
      <div data-highlight-ignore aria-hidden className="mb-1.5 text-[0.78125rem] text-ink-muted">
        Frontmatter
      </div>
      <FieldList fields={fields} />
    </div>
  );
}

export interface ResolvedLink {
  open: () => void;
  /** Target atlas node ID for cross-node hover/focus map preview. */
  previewNodeId?: string;
}

function replayLocateArrive(element: HTMLElement): void {
  if (motionMs(DUR_SLOW) === 0) return;
  // A row's cells draw its mark, and the frame around code or a diagram draws theirs.
  const frame = element.closest<HTMLElement>(".code-block, .mermaid-wrap");
  const targets =
    element.tagName === "TR"
      ? [...element.querySelectorAll<HTMLElement>(":scope > th, :scope > td")]
      : frame
        ? [element, frame]
        : [element];
  for (const target of targets) {
    target.style.animation = "none";
    void target.offsetWidth;
    target.style.animation = "";
  }
}

function scrollMarkedBlock(
  container: HTMLDivElement | null,
  focus: boolean,
  replay: boolean,
): HTMLElement | null {
  if (!container) return null;
  const target = container.querySelector<HTMLElement>('[aria-current="location"]');
  if (!target) return null;
  const scrollTarget = target.querySelector<HTMLElement>('[data-marked-line="true"]') ?? target;
  const callout = container.querySelector<HTMLElement>("[data-finding-callout]");
  const scroller = target.closest("aside");
  if (scroller) scrollIntoReadingView(scroller, scrollTarget, callout);
  else scrollTarget.scrollIntoView({ block: "center" });
  if (focus) target.focus({ preventScroll: true });
  if (replay) replayLocateArrive(target);
  return target;
}

const InsideLink = createContext(false);
const FindingNoteContext = createContext<ReactNode>(null);

/** The file around the text, which its links and code paths resolve against. */
interface FileLinks {
  text: string;
  resolveLink: ((href: string) => ResolvedLink | null) | undefined;
  resolveCodePath: ((text: string) => ResolvedLink | null) | undefined;
  onJumpLine: ((line: number, href: string) => void) | undefined;
}

const FileLinksContext = createContext<FileLinks>({
  text: "",
  resolveLink: undefined,
  resolveCodePath: undefined,
  onJumpLine: undefined,
});

function InlineCode({ content }: { content: string }) {
  const insideLink = useContext(InsideLink);
  const { resolveCodePath } = useContext(FileLinksContext);
  if (!insideLink && resolveCodePath) {
    const resolved = resolveCodePath(content);
    if (resolved) {
      const preview = resolved.previewNodeId
        ? previewHandlers([resolved.previewNodeId], "inspector")
        : {};
      return (
        <a
          href={content}
          data-path-link
          {...preview}
          onClick={(event) => {
            event.preventDefault();
            if (resolved.previewNodeId) useUi.getState().clearMapPreview("inspector");
            resolved.open();
          }}
        >
          <CodeSpan text={content} />
        </a>
      );
    }
  }
  return <CodeSpan text={content} />;
}

function ReaderCode({ className, children, node }: ComponentProps<"code"> & ExtraProps) {
  const fenced = fencedCode(className, children);
  if (!fenced) return <InlineCode content={String(children)} />;
  const lineMark = node?.properties?.["data-line-mark"];
  const mark = lineMark === "true" || lineMark === "words" ? lineMark : null;
  if (fenced.language === "mermaid") {
    return <Mermaid code={fenced.code} marked={mark !== null} blockMarked={mark === "true"} />;
  }
  return <CodeBlock {...fenced} fadeBg="surface" mark={mark} />;
}

/** Keeps a trailing icon glued to the final word or segment so it never wraps alone onto line 2. */
function bindTrailingIcon(children: ReactNode, icon: ReactNode): ReactNode {
  const splitTrail = (value: string) => {
    const match = /^([\s\S]*?)(\S+)(\s*)$/.exec(value);
    if (!match) return null;
    const prefix = match[1] ?? "";
    const word = match[2] ?? "";
    const trail = match[3] ?? "";
    let lead = prefix;
    let glue = word;
    if (word.length > 10) {
      const seg = /^([\s\S]*?[-/])([^-/\s]+)$/.exec(word);
      if (seg && (seg[2] ?? "").length <= 20) {
        lead = prefix + (seg[1] ?? "");
        glue = seg[2] ?? word;
      } else if (word.length > 20) {
        lead = prefix + word.slice(0, -4);
        glue = word.slice(-4);
      }
    }
    return { lead, glue: glue + trail };
  };
  if (typeof children === "string") {
    const parts = splitTrail(children);
    if (parts) {
      return (
        <>
          {parts.lead}
          <span className="whitespace-nowrap">
            {parts.glue}
            {icon}
          </span>
        </>
      );
    }
  }
  if (Array.isArray(children) && children.length > 0) {
    const list = children as ReactNode[];
    const last = list.at(-1);
    return (
      <>
        {list.slice(0, -1)}
        {bindTrailingIcon(last, icon)}
      </>
    );
  }
  if (isValidElement<{ children?: ReactNode; content?: string }>(children)) {
    if (children.type === "strong" || children.type === "em" || children.type === "del") {
      return cloneElement(children, undefined, bindTrailingIcon(children.props.children, icon));
    }
    const text =
      typeof children.props.content === "string"
        ? children.props.content
        : typeof children.props.children === "string"
          ? children.props.children
          : null;
    if (text !== null && text.length <= 20) {
      return (
        <span className="whitespace-nowrap">
          {children}
          {icon}
        </span>
      );
    }
  }
  return (
    <>
      {children}
      {icon}
    </>
  );
}

function ReaderLink({ href, children }: ComponentProps<"a">) {
  const { text, resolveLink, onJumpLine } = useContext(FileLinksContext);
  const link = href ?? "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(link)) {
    return (
      <InsideLink.Provider value={true}>
        <a href={link} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      </InsideLink.Provider>
    );
  }
  if (link.startsWith("#")) {
    const sectionLine = onJumpLine ? findHeadingLine(text, link.slice(1)) : null;
    if (sectionLine !== null && onJumpLine) {
      return (
        <InsideLink.Provider value={true}>
          <a
            href={link}
            onClick={(event) => {
              event.preventDefault();
              onJumpLine(sectionLine, link);
            }}
          >
            {children}
          </a>
        </InsideLink.Provider>
      );
    }
    return <span>{children}</span>;
  }
  if (!resolveLink) return <span>{children}</span>;
  const resolved = resolveLink(link);
  if (!resolved) {
    const unlinkIcon = <Unlink size={12} aria-hidden className="ml-1 inline align-[-1px]" />;
    return (
      <InsideLink.Provider value={true}>
        <Tip label={`Leads nowhere: ${link}. Click to copy the path.`} side="top">
          <button
            type="button"
            className="broken-link"
            onClick={() => void copyText(link, () => notify(`Copied the broken link ${link}`))}
          >
            {bindTrailingIcon(children, unlinkIcon)}
            <span className="sr-only"> (broken link to {link}, copies the path)</span>
          </button>
        </Tip>
      </InsideLink.Provider>
    );
  }
  const preview = resolved.previewNodeId
    ? previewHandlers([resolved.previewNodeId], "inspector")
    : {};
  return (
    <InsideLink.Provider value={true}>
      <a
        href={link}
        {...preview}
        onClick={(event) => {
          event.preventDefault();
          if (resolved.previewNodeId) useUi.getState().clearMapPreview("inspector");
          resolved.open();
        }}
      >
        {children}
      </a>
    </InsideLink.Provider>
  );
}

function readerHeading(Tag: "h3" | "h4" | "h5" | "h6", level: string) {
  return function ReaderHeading({
    node: _node,
    className,
    children,
    ...props
  }: ComponentProps<"h1"> & ExtraProps) {
    return (
      <Tag {...props} className={className ? `${level} ${className}` : level}>
        {children}
      </Tag>
    );
  };
}

function ReaderDiv({
  node: _node,
  children,
  ...props
}: ComponentProps<"div"> & ExtraProps & { "data-finding-callout-slot"?: string }) {
  const note = useContext(FindingNoteContext);
  if (props["data-finding-callout-slot"] === "true") {
    return note ? <div className="finding-callout-slot">{note}</div> : null;
  }
  return <div {...props}>{children}</div>;
}

/**
 * One set for every render. A set made in render would remount the text's links, code and diagrams
 * each time, so a jump or a rescan would drop focus and close a diagram open at full size.
 */
const READER_COMPONENTS: Components = {
  // Inspector titles are h2 under the page's h1; shift document headings by +2 so the outline never skips or duplicates h1.
  h1: readerHeading("h3", "md-h1"),
  h2: readerHeading("h4", "md-h2"),
  h3: readerHeading("h5", "md-h3"),
  h4: readerHeading("h6", "md-h4"),
  h5: readerHeading("h6", "md-h4"),
  h6: readerHeading("h6", "md-h4"),
  div: ReaderDiv,
  table: ({ children }) => (
    // Wide tables scroll sideways; ScrollArea makes the viewport focusable only when overflowing.
    <ScrollBox
      axis="x"
      fade="none"
      className="scroll-table"
      viewportClassName="table-wrap"
      viewportRender={<div role="region" aria-label="Table" />}
    >
      <table>{children}</table>
    </ScrollBox>
  ),
  pre: ({ children }) => <>{children}</>,
  code: ReaderCode,
  a: ReaderLink,
};

export function Markdown({
  text,
  markLine = null,
  markSection = null,
  lineNonce = 0,
  focusTarget = true,
  searchTerms = EMPTY_TERMS,
  onOpenSource,
  resolveLink,
  resolveCodePath,
  onJumpLine,
  frontmatterFields = NO_FIELDS,
  preSplit,
  findingNote,
}: {
  text: string;
  /** 1-based source line to scroll to and mark on the rendered block. */
  markLine?: number | null;
  /** Heading anchor or title to scroll to and mark when no line number is given. */
  markSection?: string | null;
  /** Bumped on each explicit jump so re-opening the same block scrolls and replays arrival cue. */
  lineNonce?: number;
  /** Whether scrolling to the marked block also moves keyboard focus into the reader. */
  focusTarget?: boolean;
  /** Query words from a content search hit, marked inside the hit block instead of the whole block. */
  searchTerms?: readonly string[];
  /** Switches to Source view, offered when a marked line lies inside stripped frontmatter. */
  onOpenSource?: () => void;
  /** Returns how to open a local link (and optional cross-node preview ID), or null when broken. */
  resolveLink?: (href: string) => ResolvedLink | null;
  /** Returns how to open an inline code path pointing into the atlas, or null. */
  resolveCodePath?: (text: string) => ResolvedLink | null;
  /** Jumps to a 1-based line within this file when a same-file `#heading` link is clicked. */
  onJumpLine?: (line: number, href: string) => void;
  /**
   * Fields of the frontmatter to show in a card above the text, or null when its YAML cannot be
   * read. That shows the numbered block instead, as a line opened inside it does.
   */
  frontmatterFields?: FrontmatterFields | null;
  /** Cached frontmatter/body split from the caller so warm file switches skip rescanning. */
  preSplit?: SplitMarkdown;
  /** Inline callout describing the currently opened finding, placed above the marked block or top of file. */
  findingNote?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lastLocationRef = useRef<{ key: string; target: HTMLElement | null } | null>(null);
  const split = preSplit ?? splitFrontmatter(text);
  const effectiveLine = markLine ?? (markSection ? findHeadingLine(text, markSection) : null);
  const target = resolveMarkdownLine(split, effectiveLine);
  const hasSearchTerms = searchTerms.length > 0;
  const hasFindingNote = findingNote !== undefined && findingNote !== null;
  const hasBody = split.body.trim() !== "";
  const noteInBody = hasFindingNote && target.kind === "body" && hasBody;
  const noteAtTop = hasFindingNote && !noteInBody;
  const cardFields = target.kind === "frontmatter" ? null : frontmatterFields;
  const showCard = cardFields !== null && cardFields.length > 0;
  const showFrontmatter =
    split.frontmatter !== null && !showCard && (cardFields === null || !hasBody);
  const rehypePlugins =
    target.kind === "body"
      ? [markBodyLinePlugin(target.bodyLine, hasSearchTerms ? "words" : "true", noteInBody)]
      : [];

  useSearchHighlight(containerRef, searchTerms, `${effectiveLine ?? ""}:${lineNonce}:${text}`);

  const locationKey =
    target.kind === "none" ? "" : `${target.kind}:${effectiveLine ?? ""}:${lineNonce}`;
  const attachMark = useCallback(
    (container: HTMLDivElement | null) => {
      if (!container || locationKey === "") {
        lastLocationRef.current = null;
        return;
      }
      if (lastLocationRef.current?.key === locationKey) return;
      const currentTarget = container.querySelector<HTMLElement>('[aria-current="location"]');
      if (lastLocationRef.current === null && matchingInspectorScroll(useUi.getState()) !== null) {
        lastLocationRef.current = { key: locationKey, target: currentTarget };
        return;
      }
      const sameElement =
        currentTarget !== null && lastLocationRef.current?.target === currentTarget;
      const placed = scrollMarkedBlock(container, focusTarget, sameElement);
      lastLocationRef.current = { key: locationKey, target: placed };
    },
    [locationKey, focusTarget],
  );

  return (
    <div ref={containerRef}>
      <div className="prose" ref={target.kind !== "none" ? attachMark : undefined}>
        {noteAtTop ? <div className="mb-3">{findingNote}</div> : null}
        {showCard ? <FrontmatterCard fields={cardFields} /> : null}
        {showFrontmatter && split.frontmatter !== null ? (
          <FrontmatterBlock
            frontmatter={split.frontmatter}
            markLine={target.kind === "frontmatter" ? target.line : null}
            hasSearchTerms={hasSearchTerms}
            {...(onOpenSource ? { onOpenSource } : {})}
          />
        ) : null}
        {hasBody ? (
          <FindingNoteContext.Provider value={noteInBody ? findingNote : null}>
            <FileLinksContext.Provider value={{ text, resolveLink, resolveCodePath, onJumpLine }}>
              <ReactMarkdown
                remarkPlugins={[remarkGfmParse]}
                rehypePlugins={rehypePlugins}
                components={READER_COMPONENTS}
              >
                {split.body}
              </ReactMarkdown>
            </FileLinksContext.Provider>
          </FindingNoteContext.Provider>
        ) : null}
      </div>
    </div>
  );
}
