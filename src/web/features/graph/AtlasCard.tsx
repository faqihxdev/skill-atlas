import type { Node, NodeProps } from "@xyflow/react";
import type { LucideIcon } from "lucide-react";
import { useCallback, useRef, useState, type CSSProperties } from "react";
import { prefetchFile } from "../../shared/api/queries.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi } from "../../shared/state/ui.ts";
import { CircleDashed, EyeOff, FileText, Hand, LinkBroken } from "../../shared/ui/mapIcons.tsx";
import { hueOf, KIND_COLOR, NodeIcon, SeverityMark, type KindHue } from "../../shared/ui/Marks.tsx";
import { defaultFile } from "../../shared/utils/files.ts";
import { cardSelector, rememberReturnFocus } from "../../shared/utils/focus.ts";
import { kindLabel, plural } from "../../shared/utils/format.ts";
import { DUR_SLOW, EASE_OUT_SOFT, motionMs } from "../../shared/utils/motion.ts";
import { fadeOf } from "./fade.ts";
import { clearHover, endsHoverHold, isGhostHover, leaveHover, lightHover } from "./hoverGuard.ts";
import type { VisualNode } from "./model.ts";

interface CardData extends Record<string, unknown> {
  visual: VisualNode;
  selected: boolean;
  /** Currently stepped to from the Map Focus Bar. */
  stepped: boolean;
  /** Advances on every explicit step press to replay the radial arrival pulse. */
  stepNonce: number;
  /** True once the camera arrival beat elapsed so the arrival ring plays cleanly. */
  arrivalReady: boolean;
  /** Highlighted via Chat or Inspector hover/focus preview without moving the camera. */
  preview: boolean;
  /** Belongs to the active steppable focus set (Chat or Problems). */
  inFocusSet: boolean;
  /** Connected to the hovered or selected card by a lit link. */
  connected: boolean;
  dim: boolean;
  /** Open error and warning counts; notes stay off cards. */
  errorCount: number;
  warningCount: number;
  /** Origin qualifier shown only when another card in the same lane shares this name. */
  origin: string | null;
  /** How the provider chosen as the lens treats this node. */
  lensNote: string | null;
  /**
   * Joins the map with the first view's entrance, staggered by `column` and `row`. All three are
   * read once, when the card mounts.
   */
  enter: boolean;
  column: number;
  row: number;
  /** The map's single Tab stop. */
  tabbable: boolean;
  /** Moves focus to the next card for an arrow key; returns whether it did. */
  onArrow: (from: string, key: string) => boolean;
  /** Pans the map when keyboard focus lands on a card outside the viewport. */
  onFocusElement: (element: HTMLElement) => void;
}

export type CardNode = Node<CardData, "card">;

const LENS_ICON: Record<string, LucideIcon> = {
  "when invoked": Hand,
  hidden: EyeOff,
  "not linked": LinkBroken,
  "not tracked": CircleDashed,
};

/** A lens note as a small framed icon, so it never crowds the name. The card's label says it in words. */
function LensMark({ note }: { note: string }) {
  const Icon = LENS_ICON[note] ?? CircleDashed;
  return (
    <span
      aria-hidden
      data-lens-mark
      title={note}
      className="grid h-[20px] w-[20px] place-items-center rounded-[4px] border border-control-edge text-ink-secondary"
    >
      <Icon size={12} />
    </span>
  );
}

/** Outline shapes only; fills and border colours for each state live with `.atlas-card` in styles.css. */
const SHAPE: Record<VisualNode["node"]["kind"], string> = {
  skill: "rounded-[10px] border",
  doc: "rounded-[3px] border",
  mcp: "rounded-full border",
  tool: "rounded-[3px] border border-dotted",
  provider: "rounded-full border border-ink-primary bg-ink-primary text-canvas",
};

let measureContext: CanvasRenderingContext2D | null = null;
const WIDTH_CACHE_LIMIT = 2000;
const widthCache = new Map<string, number>();

function textWidth(text: string, font: string): number {
  const key = `${font}\0${text}`;
  const cached = widthCache.get(key);
  if (cached !== undefined) return cached;
  measureContext ??= document.createElement("canvas").getContext("2d");
  const measured = measureContext
    ? (() => {
        measureContext.font = font;
        return measureContext.measureText(text).width;
      })()
    : text.length * 8;
  if (widthCache.size >= WIDTH_CACHE_LIMIT) widthCache.clear();
  widthCache.set(key, measured);
  return measured;
}

/**
 * Shortens `name` in the middle to fit `width`, keeping its last word whole where it can
 * ("presentation-…workflows"), so names that differ at the end stay distinct.
 */
function middleElide(name: string, width: number, font: string): string {
  if (width <= 0 || textWidth(name, font) <= width) return name;
  // The last word keeps its file extension: "bridge.md", not "md".
  const lastWord = /[-_]([^-_]+)$/.exec(name)?.[1] ?? "";
  const tail = lastWord.length >= 3 && lastWord.length <= 12 ? lastWord : name.slice(-6);
  const fits = (head: number) => textWidth(`${name.slice(0, head)}…${tail}`, font) <= width;
  let low = 0;
  let high = name.length - tail.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return low >= 3 ? `${name.slice(0, low)}…${tail}` : name;
}

interface NameEntry {
  name: string;
  hasOrigin: boolean;
  /** Latest width delivered by the shared ResizeObserver, or null before the first observation. */
  observedWidth: number | null;
  shown: string | null;
}

const nameEntries = new Map<HTMLSpanElement, NameEntry>();
const pendingNames = new Set<HTMLSpanElement>();
let flushScheduled = false;
let sharedNameObserver: ResizeObserver | null = null;
let fontsHooked = false;

function flushPendingNames(): void {
  flushScheduled = false;
  if (pendingNames.size === 0) return;
  // Phase 1: read all widths and fonts before writing any textContent so cards share one layout.
  const batch: { element: HTMLSpanElement; entry: NameEntry; width: number; font: string }[] = [];
  for (const element of pendingNames) {
    const entry = nameEntries.get(element);
    if (!entry || !element.isConnected) continue;
    const width = entry.observedWidth ?? element.clientWidth;
    // The `font` shorthand reads as "" when any font longhand is non-default.
    const style = getComputedStyle(element);
    const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    batch.push({ element, entry, width, font });
  }
  pendingNames.clear();
  // Phase 2: write only elements whose displayed string or basis actually changed.
  for (const { element, entry, width, font } of batch) {
    if (entry.hasOrigin) {
      const fullBasis = `${Math.ceil(textWidth(entry.name, font))}px`;
      if (element.style.flexBasis !== fullBasis) element.style.flexBasis = fullBasis;
    } else if (element.style.flexBasis !== "") {
      element.style.flexBasis = "";
    }
    const next = middleElide(entry.name, width, font);
    if (next !== entry.shown) {
      entry.shown = next;
      element.textContent = next;
    }
  }
}

function scheduleNameFlush(element: HTMLSpanElement): void {
  pendingNames.add(element);
  if (flushScheduled) return;
  flushScheduled = true;
  queueMicrotask(flushPendingNames);
}

function refitAllNames(): void {
  widthCache.clear();
  for (const element of nameEntries.keys()) pendingNames.add(element);
  if (pendingNames.size > 0) flushPendingNames();
}

function ensureSharedNameTracking(): ResizeObserver {
  if (!sharedNameObserver) {
    sharedNameObserver = new ResizeObserver((records) => {
      for (const record of records) {
        const element = record.target as HTMLSpanElement;
        const entry = nameEntries.get(element);
        if (!entry) continue;
        const width = record.contentRect.width;
        if (entry.observedWidth === width && entry.shown !== null) continue;
        entry.observedWidth = width;
        pendingNames.add(element);
      }
      if (pendingNames.size > 0) flushPendingNames();
    });
  }
  if (!fontsHooked) {
    fontsHooked = true;
    // `loadingdone` fires for both initial fonts and late unicode-range subsets (e.g. `latin-ext` on unfold).
    document.fonts.addEventListener("loadingdone", refitAllNames);
  }
  return sharedNameObserver;
}

/**
 * The name, shortened in the middle to the space it has. The card's own label carries the full
 * name, so this text is only drawn: it is written into the element directly, after measuring.
 */
function NameText({ name, hasOrigin }: { name: string; hasOrigin: boolean }) {
  return (
    <span
      className={`block min-w-0 overflow-hidden text-ellipsis ${
        hasOrigin ? "shrink-[1] grow-0" : "flex-1"
      }`}
      ref={(element) => {
        if (!element) return;
        const observer = ensureSharedNameTracking();
        nameEntries.set(element, {
          name,
          hasOrigin,
          observedWidth: null,
          shown: element.textContent,
        });
        observer.observe(element);
        scheduleNameFlush(element);
        return () => {
          observer.unobserve(element);
          nameEntries.delete(element);
          pendingNames.delete(element);
        };
      }}
    />
  );
}

function displayName(visual: VisualNode): string {
  const { node } = visual;
  return node.kind === "doc" ? node.name.replace(/^notes\//, "") : node.name;
}

export function AtlasCard({ data }: NodeProps<CardNode>) {
  const { visual } = data;
  const { node } = visual;
  const select = useUi((state) => state.select);
  const setCardFocus = useUi((state) => state.setCardFocus);
  const [entrance] = useState(() =>
    data.enter ? ({ "--lane": data.column, "--row": data.row } as CSSProperties) : undefined,
  );
  const pulsedNonceRef = useRef(0);
  const pulseOnArrive = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || !data.stepped || !data.arrivalReady || data.stepNonce === 0) return;
      if (pulsedNonceRef.current === data.stepNonce) return;
      pulsedNonceRef.current = data.stepNonce;
      const ms = motionMs(DUR_SLOW);
      if (ms === 0) return;
      element.animate(
        [
          {
            boxShadow:
              "0 0 0 2px var(--color-canvas), 0 0 0 3.5px var(--color-ink-primary), 0 0 0 4px color-mix(in srgb, var(--color-ink-primary) 30%, transparent)",
          },
          {
            boxShadow:
              "0 0 0 2px var(--color-canvas), 0 0 0 3.5px var(--color-ink-primary), 0 0 0 11px color-mix(in srgb, var(--color-ink-primary) 0%, transparent)",
          },
        ],
        { duration: ms, easing: EASE_OUT_SOFT },
      );
    },
    [data.stepped, data.arrivalReady, data.stepNonce],
  );
  const provider = node.kind === "provider";
  const name = displayName(visual);
  const primaryFile = defaultFile(node);
  const warmPrimary = () => {
    if (primaryFile && primaryFile.lines !== null) prefetchFile(node.id, primaryFile.path);
  };
  const lightLinks = () => {
    lightHover(node.id);
    warmPrimary();
  };
  // One file is the skill itself, so only a skill with more files says how many.
  const fileCount = node.kind === "skill" && node.files.length > 1 ? node.files.length : null;

  const label = [
    `${kindLabel(node)}: ${node.name}`,
    data.origin,
    fileCount === null ? null : `${fileCount} files`,
    data.errorCount > 0 ? plural(data.errorCount, "error") : null,
    data.warningCount > 0 ? plural(data.warningCount, "warning") : null,
    data.lensNote,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div className={entrance ? "atlas-card-wrap" : "atlas-card-fade"} style={entrance}>
      <div
        ref={pulseOnArrive}
        className={`atlas-card pointer-events-auto relative flex items-center gap-[8px] overflow-hidden px-[12px] ${SHAPE[node.kind]}`}
        data-dim={data.dim}
        data-selected={data.selected}
        data-stepped={data.stepped}
        data-preview={data.preview}
        data-connected={data.connected}
        data-fade={fadeOf(data)}
        data-kind={node.kind}
        style={
          {
            width: visual.w,
            height: visual.h,
            "--card-kind": KIND_COLOR[hueOf(node)].cssVar,
          } as CSSProperties
        }
        onPointerEnter={(event) => {
          if (!isGhostHover(event.clientX, event.clientY)) lightLinks();
        }}
        onPointerMove={(event) => {
          if (endsHoverHold(event.clientX, event.clientY)) lightLinks();
        }}
        onPointerLeave={() => leaveHover(node.id)}
      >
        <button
          type="button"
          data-card-main={node.id}
          tabIndex={data.tabbable ? 0 : -1}
          aria-label={label}
          aria-current={data.selected ? "true" : undefined}
          title={node.name}
          className="absolute inset-0 cursor-pointer rounded-[inherit] focus-visible:outline-none"
          onPointerDown={warmPrimary}
          onClick={() => {
            warmPrimary();
            rememberReturnFocus(cardSelector(node.id));
            const ui = useUi.getState();
            if (ui.focusStep !== null) {
              if (data.inFocusSet) ui.syncFocusStep(node.id);
              else ui.clearFocusStep();
            }
            select(node.id);
            if (window.innerWidth < 768) useChatStore.getState().dismiss();
          }}
          onFocus={(event) => {
            setCardFocus(node.id);
            // Focus handed back after a mouse click shows no ring, so it must not light the map.
            if (event.currentTarget.matches(":focus-visible")) lightHover(node.id);
            warmPrimary();
            data.onFocusElement(event.currentTarget);
          }}
          onBlur={() => clearHover(node.id)}
          onKeyDown={(event) => {
            if (data.onArrow(node.id, event.key)) event.preventDefault();
          }}
        />
        <NodeIcon
          node={node}
          size={14}
          onFill={provider}
          className="pointer-events-none shrink-0"
        />
        <div
          className={`pointer-events-none flex min-w-0 flex-1 items-baseline gap-[5px] font-display leading-tight whitespace-nowrap ${
            node.kind === "skill"
              ? "text-[15px] font-semibold text-ink-primary"
              : provider
                ? "text-[14.5px] font-semibold"
                : "text-[14.5px] font-medium"
          }`}
        >
          <NameText name={name} hasOrigin={Boolean(data.origin)} />
          {data.origin ? (
            <span
              aria-hidden
              data-card-origin
              className="max-w-[110px] min-w-[2.25rem] shrink-[10000] truncate font-sans text-[11.5px] font-normal text-ink-muted"
            >
              {data.origin}
            </span>
          ) : null}
        </div>
        <div className="pointer-events-none flex shrink-0 items-center gap-[6px]">
          {/* The hand already shows on the card's own icon, so a second one adds nothing. */}
          {data.lensNote &&
          !(data.lensNote === "when invoked" && node.kind === "skill" && node.userInvoked) ? (
            <LensMark note={data.lensNote} />
          ) : null}
          {data.errorCount > 0 || data.warningCount > 0 ? (
            <span
              className={`flex items-center gap-[6px] text-[13px] font-medium tabular-nums ${
                provider
                  ? "h-[18px] rounded-full bg-canvas px-[7px] text-ink-primary"
                  : "text-ink-secondary"
              }`}
            >
              {data.errorCount > 0 ? (
                <span className="flex items-center gap-[4px]">
                  <SeverityMark severity="error" />
                  <span className="cap-box">{data.errorCount}</span>
                </span>
              ) : null}
              {data.warningCount > 0 ? (
                <span className="flex items-center gap-[4px]">
                  <SeverityMark severity="warning" />
                  <span className="cap-box">{data.warningCount}</span>
                </span>
              ) : null}
            </span>
          ) : null}
          {/* The card's label already says how many files, so screen readers skip this. */}
          {fileCount === null ? null : (
            <span
              aria-hidden
              data-file-count
              className="flex items-center gap-[3px] text-[13px] text-ink-muted tabular-nums"
            >
              <FileText size={12} className="shrink-0" />
              <span className="cap-box">{fileCount}</span>
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export type LaneNode = Node<
  {
    text: string;
    count?: number;
    kinds: KindHue[];
    level: "lane" | "subgroup";
    /** A sub-group heading inside a frame that a filter dims. */
    dim: boolean;
  },
  "lane"
>;

export function LaneLabel({ data }: NodeProps<LaneNode>) {
  if (data.level === "subgroup") {
    return (
      <div
        aria-hidden
        title={data.text}
        className={`atlas-card-fade pointer-events-none -mx-[6px] block w-fit max-w-[calc(100%+12px)] truncate rounded-full bg-map-frame px-[6px] py-[2px] font-display text-[13px] leading-[18px] select-none ${
          data.dim ? "font-medium text-ink-dim" : "font-semibold text-ink-secondary"
        }`}
      >
        {data.text}
      </div>
    );
  }
  return (
    <div
      aria-hidden
      className="pointer-events-none -mx-[10px] -my-[3px] flex w-fit items-center gap-[8px] rounded-full bg-canvas px-[10px] py-[3px] font-display text-[17px] leading-[1.2] font-medium whitespace-nowrap text-ink-muted select-none"
    >
      {data.kinds.length > 0 ? (
        <span className="flex shrink-0 items-center gap-[4px]">
          {data.kinds.map((kind) => (
            <span
              key={kind}
              data-lane-dot={kind}
              className={`size-[9px] shrink-0 rounded-full ${KIND_COLOR[kind].bg}`}
            />
          ))}
        </span>
      ) : null}
      <span className="inline-flex items-baseline gap-[5px]">
        <span data-lane-name>{data.text}</span>
        {data.count !== undefined ? (
          <span data-lane-count className="text-[15px] font-normal tabular-nums">
            ({data.count})
          </span>
        ) : null}
      </span>
    </div>
  );
}
