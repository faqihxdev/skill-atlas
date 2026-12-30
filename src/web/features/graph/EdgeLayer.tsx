import { useMemo, useRef, useState, type CSSProperties, type TransitionEvent } from "react";
import type { Box } from "../../shared/hooks/useAnimatedBoxes.ts";
import { useOnChange } from "../../shared/hooks/useOnChange.ts";
import { useTimers } from "../../shared/hooks/useTimers.ts";
import { KIND_COLOR, type KindHue } from "../../shared/ui/Marks.tsx";
import { DUR_LINK_RETRACT, motionMs, prefersReducedMotion } from "../../shared/utils/motion.ts";
import { GROUP_HEAD } from "./layout.ts";
import { linkShape, portLayout, shapeIntersectsRect, type Point, type Shape } from "./linkShape.ts";
import type { LinkEnd, VisualEdge } from "./model.ts";

const DOT_RADIUS = 3;
/**
 * Padding added around each lit edge's control-point bounds when building its SVG mask, so the
 * line stroke never clips at any point along the draw or retract transition.
 */
const MASK_PAD = 16;
/** How far past a card's sides a lit link stays faint, so it never runs over the card's port dots. */
const PORT_MARGIN = 6;

export interface PositionedEdge {
  edge: VisualEdge;
  targetKind: KindHue;
  shape: Shape;
}

interface LeavingEdge {
  item: PositionedEdge;
  pairKey: string;
  gen: number;
}

interface RetractState {
  activeSig: string;
  resetRef: unknown;
  resetKey: string;
  prevGeometry: readonly PositionedEdge[];
  leaving: LeavingEdge[];
  generation: number;
}

interface FadeBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

function canonicalPairKey(source: string, target: string): string {
  return source < target ? `${source}|${target}` : `${target}|${source}`;
}

const edgeMaskIds = new Map<string, string>();
let nextMaskId = 0;

/** Stable SVG mask ID per edge so surviving masks stay cached as other edges enter or leave. */
function stableMaskId(edgeId: string): string {
  const existing = edgeMaskIds.get(edgeId);
  if (existing !== undefined) return existing;
  nextMaskId += 1;
  const id = `lit-line-${nextMaskId}`;
  edgeMaskIds.set(edgeId, id);
  return id;
}

interface FadeRectCacheEntry {
  ends: ReadonlyMap<string, LinkEnd>;
  openGroups: readonly string[];
  fadeBoxes: readonly FadeBox[];
  rects: FadeRect[];
}

const fadeRectCache = new WeakMap<ReadonlyMap<string, Box>, FadeRectCacheEntry>();

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let at = 0; at < a.length; at += 1) {
    if (a[at] !== b[at]) return false;
  }
  return true;
}

function sameFadeBoxes(a: readonly FadeBox[], b: readonly FadeBox[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let at = 0; at < a.length; at += 1) {
    const left = a[at];
    const right = b[at];
    if (
      !left ||
      !right ||
      left.id !== right.id ||
      left.x !== right.x ||
      left.y !== right.y ||
      left.w !== right.w ||
      left.h !== right.h
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Builds and caches fade rectangles per layout map, avoiding redundant scans when the caller
 * passes freshly created `openGroups` or `fadeBoxes` arrays with unchanged contents.
 */
function buildFadeRects(
  boxes: ReadonlyMap<string, Box>,
  ends: ReadonlyMap<string, LinkEnd>,
  openGroups: readonly string[],
  fadeBoxes: readonly FadeBox[],
): FadeRect[] {
  const cached = fadeRectCache.get(boxes);
  if (
    cached &&
    cached.ends === ends &&
    sameStrings(cached.openGroups, openGroups) &&
    sameFadeBoxes(cached.fadeBoxes, fadeBoxes)
  ) {
    return cached.rects;
  }
  const rects: FadeRect[] = [];
  for (const id of openGroups) {
    const box = boxes.get(id);
    if (box?.w === undefined) continue;
    rects.push({
      key: id,
      ownerId: id,
      x: box.x - 2,
      y: box.y - 2,
      w: box.w + 4,
      h: GROUP_HEAD + 4,
    });
  }
  for (const box of fadeBoxes) {
    rects.push({
      key: box.id,
      ownerId: undefined,
      x: box.x - 2,
      y: box.y - 2,
      w: box.w + 4,
      h: box.h + 4,
    });
  }
  for (const [id, box] of boxes) {
    const visual = ends.get(id);
    if (!visual) continue;
    const width = box.w ?? visual.w;
    rects.push({
      key: id,
      ownerId: id,
      x: box.x - PORT_MARGIN,
      y: box.y - 2,
      w: width + 2 * PORT_MARGIN,
      h: box.h + 4,
    });
  }
  fadeRectCache.set(boxes, { ends, openGroups, fadeBoxes, rects });
  return rects;
}

function maskCutoutPath(hits: readonly FadeRect[]): string {
  return hits.map((rect) => `M${rect.x},${rect.y}h${rect.w}v${rect.h}h${-rect.w}Z`).join(" ");
}

/**
 * Lays out ports and shapes the currently active links (oriented outward from the active card)
 * using only lit ends, while checking all card boxes for gutter width.
 */
export function computeEdgeGeometry(
  edges: readonly VisualEdge[],
  ends: ReadonlyMap<string, LinkEnd>,
  boxes: ReadonlyMap<string, Box>,
  /** Headers of open groups, where a hub's joined links end. */
  headers: ReadonlyMap<string, LinkEnd>,
): PositionedEdge[] {
  if (edges.length === 0) return [];
  const resolved: {
    edge: VisualEdge;
    source: LinkEnd;
    sourceBox: Box;
    target: LinkEnd;
    targetBox: Box;
  }[] = [];
  for (const edge of edges) {
    const source = ends.get(edge.source);
    const target = ends.get(edge.target) ?? headers.get(edge.target);
    const sourceBox = boxes.get(edge.source);
    const targetBox = boxes.get(edge.target);
    if (!source || !target || !sourceBox || !targetBox) continue;
    resolved.push({ edge, source, sourceBox, target, targetBox });
  }
  if (resolved.length === 0) return [];
  const cardBoxes = new Map<string, Box>();
  for (const [id, box] of boxes) {
    const end = ends.get(id);
    if (end) cardBoxes.set(id, box.w === undefined ? { ...box, w: end.w } : box);
  }
  const ports = portLayout(
    resolved.map(({ edge, source, sourceBox, target, targetBox }) => ({
      sourceId: edge.source,
      source,
      sourceBox,
      targetId: edge.target,
      target,
      targetBox,
    })),
    cardBoxes,
  );
  return resolved.map(({ edge, source, sourceBox, target, targetBox }) => ({
    edge,
    targetKind: target.hue,
    shape: linkShape(source, sourceBox, edge.source, target, targetBox, edge.target, ports),
  }));
}

interface FadeRect {
  key: string;
  /** Node ID skipped when this rect belongs to one of the lit edge's own ends. */
  ownerId: string | undefined;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Draws the hovered, focused or selected node's links and edge dots above the cards. Each link
 * and edge dot keeps one stable DOM element across active and retracting states so CSS
 * transitions smoothly reverse from the exact drawn fraction (no flash on quick brushes), and
 * clear immediately on layout/filter changes or under reduced motion.
 */
export function EdgeLayer({
  geometry,
  ends,
  boxes,
  openGroups,
  fadeBoxes,
  resetRef,
  resetKey,
}: {
  /** Precomputed link shapes for the currently active node. */
  geometry: readonly PositionedEdge[];
  /** The cards, and the folded groups that stand in for the cards inside them. */
  ends: ReadonlyMap<string, LinkEnd>;
  /** Where every end is; boxes of anything else on the map are ignored. */
  boxes: ReadonlyMap<string, Box>;
  /** Open group frames, whose headers a lit link fades across like a card unless it ends there. */
  openGroups: readonly string[];
  /** Other names on the map, such as sub-group headings, that a lit link fades across. */
  fadeBoxes: readonly { id: string; x: number; y: number; w: number; h: number }[];
  /** Layout object identity; changing it (fold/unfold or rescan) clears retracting links at once. */
  resetRef: unknown;
  /** Filter state key; changing lens or highlight clears retracting links at once. */
  resetKey: string;
}) {
  const activeSig = geometry.map((item) => item.edge.id).join("\n");
  const [retract, setRetract] = useState<RetractState>(() => ({
    activeSig,
    resetRef,
    resetKey,
    prevGeometry: geometry,
    leaving: [],
    generation: 0,
  }));
  const timers = useTimers();
  const pendingDropsRef = useRef<Map<string, number> | null>(null);
  const flushQueuedRef = useRef(false);

  const resetChanged = retract.resetRef !== resetRef || retract.resetKey !== resetKey;
  if (retract.activeSig !== activeSig || resetChanged) {
    if (resetChanged || prefersReducedMotion()) {
      setRetract({
        activeSig,
        resetRef,
        resetKey,
        prevGeometry: geometry,
        leaving: [],
        generation: retract.generation,
      });
    } else {
      const activePairs = new Set(
        geometry.map((item) => canonicalPairKey(item.edge.source, item.edge.target)),
      );
      const nextGen = retract.generation + 1;
      const departing: LeavingEdge[] = [];
      for (const item of retract.prevGeometry) {
        const pairKey = canonicalPairKey(item.edge.source, item.edge.target);
        if (activePairs.has(pairKey)) continue;
        departing.push({ item, pairKey, gen: nextGen });
      }
      // Replace any older still-retracting generation when a new wave departs so rapid clicks or
      // sweeps never accumulate multiple concurrent sets of retracting edges.
      const nextLeaving =
        departing.length > 0
          ? departing
          : retract.leaving.filter((entry) => !activePairs.has(entry.pairKey));
      setRetract({
        activeSig,
        resetRef,
        resetKey,
        prevGeometry: geometry,
        leaving: nextLeaving,
        generation: departing.length > 0 ? nextGen : retract.generation,
      });
    }
  }

  const leaving = resetChanged || prefersReducedMotion() ? [] : retract.leaving;
  const fallbackGen = leaving.length === 0 ? 0 : retract.generation;
  useOnChange(fallbackGen, (gen) => {
    if (gen === 0) {
      timers.clear("retract-fallback");
      return;
    }
    timers.schedule(
      "retract-fallback",
      () => {
        setRetract((current) => {
          const next = current.leaving.filter((entry) => entry.gen > gen);
          return next.length === current.leaving.length ? current : { ...current, leaving: next };
        });
      },
      motionMs(DUR_LINK_RETRACT) + 60,
    );
  });

  const allFadeRects = useMemo(
    () => buildFadeRects(boxes, ends, openGroups, fadeBoxes),
    [boxes, ends, openGroups, fadeBoxes],
  );

  if (geometry.length === 0 && leaving.length === 0) return null;

  /** Batches finished or cancelled retract transitions in one microtask commit. */
  const handleEdgeTransition = (event: TransitionEvent<SVGSVGElement>) => {
    if (event.propertyName !== "stroke-dashoffset") return;
    const target = event.target;
    if (!(target instanceof SVGPathElement)) return;
    if (target.dataset["retracting"] !== "true") return;
    const edgeId = target.dataset["edge"];
    if (!edgeId) return;
    const gen = Number(target.dataset["retractGen"]);
    let pending = pendingDropsRef.current;
    if (!pending) {
      pending = new Map<string, number>();
      pendingDropsRef.current = pending;
    }
    pending.set(edgeId, gen);
    if (flushQueuedRef.current) return;
    flushQueuedRef.current = true;
    queueMicrotask(() => {
      flushQueuedRef.current = false;
      const batch = pendingDropsRef.current;
      if (!batch || batch.size === 0) return;
      const dropMap = new Map(batch);
      batch.clear();
      setRetract((current) => {
        if (current.leaving.length === 0) return current;
        const next = current.leaving.filter(
          (entry) => dropMap.get(entry.item.edge.id) !== entry.gen,
        );
        return next.length === current.leaving.length ? current : { ...current, leaving: next };
      });
    });
  };

  // Keep active and retracting edges in one stable sorted order so flipping active <-> retracting
  // preserves the exact DOM element without `insertBefore` cancelling its live CSS transition.
  const activeIds = new Set(geometry.map((item) => item.edge.id));
  const combinedEdges = [
    ...geometry.map((item) => ({ item, retracting: false, gen: 0 })),
    ...leaving
      .filter((entry) => !activeIds.has(entry.item.edge.id))
      .map((entry) => ({ item: entry.item, retracting: true, gen: entry.gen })),
  ].sort((a, b) =>
    a.item.edge.id < b.item.edge.id ? -1 : a.item.edge.id > b.item.edge.id ? 1 : 0,
  );

  // All lit links attached to a side of a card share one centred dot. Keeping active and leaving
  // dots in one sorted map preserves each dot's DOM element as it fades in or out.
  const marks = new Map<string, Point & { targetKind: KindHue | "mixed"; retracting: boolean }>();
  for (const { edge, shape, targetKind } of geometry) {
    const entries: [string, Point][] = [
      [`${edge.source}|${shape.outSide}`, shape.out],
      [`${edge.target}|${shape.inSide}`, shape.in],
    ];
    for (const [key, point] of entries) {
      const mark = marks.get(key);
      if (mark) {
        if (mark.targetKind !== targetKind) mark.targetKind = "mixed";
      } else {
        marks.set(key, { ...point, targetKind, retracting: false });
      }
    }
  }
  for (const { item } of leaving) {
    const { edge, shape, targetKind } = item;
    const entries: [string, Point][] = [
      [`${edge.source}|${shape.outSide}`, shape.out],
      [`${edge.target}|${shape.inSide}`, shape.in],
    ];
    for (const [key, point] of entries) {
      const mark = marks.get(key);
      if (mark) {
        if (!mark.retracting) continue;
        if (mark.targetKind !== targetKind) mark.targetKind = "mixed";
      } else {
        marks.set(key, { ...point, targetKind, retracting: true });
      }
    }
  }
  const sortedMarks = [...marks.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  // Lit links run over the cards in their way, so they can be followed end to end. Across a
  // card or an open group's header that is not one of its ends, a link turns faint, so the
  // name there stays readable. Each mask is sized to its own edge and carries only cards/labels
  // whose box the curve actually crosses; clear edges need no mask at all.
  const entries = combinedEdges.map(({ item, retracting, gen }) => {
    const minX = Math.floor(item.shape.bounds.minX - MASK_PAD);
    const minY = Math.floor(item.shape.bounds.minY - MASK_PAD);
    const maxX = Math.ceil(item.shape.bounds.maxX + MASK_PAD);
    const maxY = Math.ceil(item.shape.bounds.maxY + MASK_PAD);
    const hits: FadeRect[] = [];
    for (const rect of allFadeRects) {
      if (rect.ownerId === item.edge.source || rect.ownerId === item.edge.target) continue;
      if (shapeIntersectsRect(item.shape, rect)) {
        hits.push(rect);
      }
    }
    return {
      item,
      retracting,
      gen,
      maskId: hits.length > 0 ? stableMaskId(item.edge.id) : undefined,
      area: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
      cutoutPath: hits.length > 0 ? maskCutoutPath(hits) : "",
    };
  });

  const masked = entries.filter((entry) => entry.maskId !== undefined);

  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute top-0 left-0 overflow-visible"
      style={{ zIndex: 1000 }}
      width="1"
      height="1"
      onTransitionEnd={handleEdgeTransition}
      onTransitionCancel={handleEdgeTransition}
    >
      {masked.length > 0 ? (
        <defs>
          {masked.map(({ item, maskId, area, cutoutPath }) => (
            <mask key={item.edge.id} id={maskId} maskUnits="userSpaceOnUse" {...area}>
              <rect {...area} fill="white" />
              <path d={cutoutPath} fill="#4d4d4d" />
            </mask>
          ))}
        </defs>
      ) : null}
      {entries.map(({ item: { edge, targetKind, shape }, retracting, gen, maskId }) => (
        <g key={edge.id} mask={maskId ? `url(#${maskId})` : undefined}>
          <path
            d={shape.lit}
            className={retracting ? "atlas-edge atlas-edge-retract" : "atlas-edge atlas-edge-draw"}
            data-active={retracting ? undefined : ""}
            data-retracting={retracting ? "true" : undefined}
            data-retract-gen={retracting ? gen : undefined}
            data-edge={edge.id}
            data-target-kind={targetKind}
            data-structural={edge.structural}
            pathLength={1}
            style={{ "--edge-color": KIND_COLOR[targetKind].cssVar } as CSSProperties}
          />
        </g>
      ))}
      {sortedMarks.map(([key, mark]) => {
        const singleKind = mark.targetKind !== "mixed" ? mark.targetKind : null;
        return (
          <circle
            key={key}
            cx={mark.x}
            cy={mark.y}
            r={DOT_RADIUS}
            className={mark.retracting ? "atlas-port atlas-port-retract" : "atlas-port"}
            data-active={mark.retracting ? undefined : "true"}
            data-retracting={mark.retracting ? "true" : undefined}
            data-target-kind={singleKind ?? undefined}
            style={
              singleKind
                ? ({ "--port-color": KIND_COLOR[singleKind].cssVar } as CSSProperties)
                : undefined
            }
          />
        );
      })}
    </svg>
  );
}
