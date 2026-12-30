/**
 * Compact organic layout for flowcharts, as pure geometry: measured boxes in, centres and edge
 * routes out. It never touches the DOM, so tests run it exactly as the browser does.
 */

export interface Point {
  x: number;
  y: number;
}

/**
 * The outline inside a node's box: edges stop at it and may pass a diamond's empty corners. A
 * hexagon is Mermaid's: flat top and bottom, its points a quarter of its height in from each side.
 */
export type Outline = "box" | "diamond" | "ellipse" | "hexagon";

export interface OrganicNodeInput {
  id: string;
  width: number;
  height: number;
  shape?: Outline | undefined;
  parentId?: string | undefined;
  isGroup?: boolean | undefined;
  /** A group's title, drawn across its top edge above its children. */
  titleWidth?: number | undefined;
  titleHeight?: number | undefined;
}

export interface OrganicEdgeInput {
  id: string;
  source: string;
  target: string;
  labelWidth?: number | undefined;
  labelHeight?: number | undefined;
  /** An arrowhead at the source end, as on `<-->`; none unless set. */
  startArrow?: boolean | undefined;
  /** An arrowhead at the target end; drawn unless set false, as on `---`. */
  endArrow?: boolean | undefined;
}

interface OrganicOptions {
  /** Least clearance between two boxes. */
  gap?: number | undefined;
  /** Least visible run of an edge between the boxes it joins, room for its arrowhead. */
  edgeGap?: number | undefined;
  /** Width over height the layout aims for. */
  targetAspect?: number | undefined;
  /** Mermaid's direction: `LR` and `RL` read across, anything else reads down. */
  direction?: string | undefined;
}

export interface OrganicInput {
  nodes: readonly OrganicNodeInput[];
  edges: readonly OrganicEdgeInput[];
  options?: OrganicOptions | undefined;
}

/** A node or group, by its centre. */
export interface PlacedBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  shape: Outline;
  isGroup: boolean;
  parentId: string | null;
  /** A group's title, centred across its top edge. */
  title?: { width: number; height: number } | undefined;
}

/**
 * `points` starts and ends at the two centres, with the curve sampled between, clear of both boxes.
 * Mermaid clips each end to the real shape along the ray to its nearest sample, so no sample may sit
 * on the clip point itself: two equal points would give the arrowhead no direction.
 */
export interface RoutedEdge {
  id: string;
  points: Point[];
  label: Point;
}

export interface OrganicLayout {
  nodes: PlacedBox[];
  edges: RoutedEdge[];
  width: number;
  height: number;
}

interface Settings {
  gap: number;
  edgeGap: number;
  aspect: number;
  horizontal: boolean;
}

interface Size {
  width: number;
  height: number;
}

interface Shaped extends Size {
  shape: Outline;
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const DEFAULT_GAP = 18;
const DEFAULT_EDGE_GAP = 26;
const DEFAULT_ASPECT = 1.15;
/** Clear run of line on each side of an edge label, so the arrow still reads. */
const LABEL_MARGIN = 12;
const GROUP_PAD = 12;
const TITLE_GAP = 6;
/** Pairs further apart than this many hops feel no stress, so folded chains stay folded. */
const STRESS_HOPS = 3;
const SWEEPS = 180;
/** Squared relative node move below which relaxation stops once held for two sweeps. */
const RELAX_STOP_SQ = 0.01;
const RELAX_STABLE_SWEEPS = 2;
const FOLD_COST = 0.12;
const FLOW_WEIGHT = 0.5;
/** Share of two boxes' half-extents by which a successor should sit past its predecessor. */
const FLOW_SEPARATION = 0.5;
const ENTRY_WEIGHT = 1.5;
const ASPECT_WEIGHT = 0.02;
const CURVE_SAMPLES = 8;
/** Extra length per edge beyond five at a pair's two ends. */
const HUB_ROOM = 5;
/** Share of a lane's overlap removed per sweep. */
const LANE_PUSH = 0.5;
/** Minimum lane push (px) that keeps lane-only passes running after relaxation. */
const LANE_STOP_PUSH = 0.01;
/** Lane-only passes after relaxation, so stress cannot drag a box back onto an edge. */
const LANE_PASSES = 30;
const UNTANGLE_TRIAL_SWEEPS = 50;
const UNTANGLE_TRIAL_LANE_PASSES = 10;
/**
 * How far every inner point stays from an edge's ends. Mermaid shifts any point within its
 * arrowhead size (4 px) of an end, which kinks the curve and turns the arrowhead sideways.
 */
const END_CLEARANCE = 8;
/** Half the side of the compact box an arrowhead covers outside an edge's end. */
const ARROW_HALF = 6;

/** Outward unit normal of `box`'s outline at a border point `point`. */
export function faceNormal(
  box: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">,
  point: Point,
): Point {
  const dx = point.x - box.x;
  const dy = point.y - box.y;
  const a = Math.max(1e-6, box.width / 2);
  const b = Math.max(1e-6, box.height / 2);
  if (box.shape === "ellipse") {
    const nx = dx / (a * a);
    const ny = dy / (b * b);
    const len = Math.hypot(nx, ny);
    return len > 1e-9 ? { x: nx / len, y: ny / len } : { x: 0, y: -1 };
  }
  if (box.shape === "diamond") {
    const nx = (dx >= 0 ? 1 : -1) / a;
    const ny = (dy >= 0 ? 1 : -1) / b;
    const len = Math.hypot(nx, ny);
    return { x: nx / len, y: ny / len };
  }
  if (box.shape === "hexagon") {
    const inset = Math.min(box.height / 4, box.width / 2);
    const flatHalf = a - inset;
    if (Math.abs(dx) <= flatHalf + 0.5 && Math.abs(dy) >= b - 1.5) {
      return { x: 0, y: dy >= 0 ? 1 : -1 };
    }
    const sx = dx >= 0 ? 1 : -1;
    if (Math.abs(dy) < 1.5) return { x: sx, y: 0 };
    const slope = inset / b;
    const sy = dy >= 0 ? 1 : -1;
    const len = Math.hypot(1, slope);
    return { x: sx / len, y: (sy * slope) / len };
  }
  if (Math.abs(dx) / a >= Math.abs(dy) / b) return { x: dx >= 0 ? 1 : -1, y: 0 };
  return { x: 0, y: dy >= 0 ? 1 : -1 };
}

const MAX_OFF_NORMAL = (28 * Math.PI) / 180;
const COS_MAX_OFF_NORMAL = Math.cos(MAX_OFF_NORMAL);
const SIN_MAX_OFF_NORMAL = Math.sin(MAX_OFF_NORMAL);

/** Clamps an outward approach direction so it stays within 28° of the face's outward normal. */
function clampToNormal(inDir: Point, normal: Point): Point | null {
  const dot = inDir.x * normal.x + inDir.y * normal.y;
  if (dot >= COS_MAX_OFF_NORMAL) return null;
  const cross = normal.x * inDir.y - normal.y * inDir.x;
  const sign = cross >= 0 ? 1 : -1;
  const sin = SIN_MAX_OFF_NORMAL * sign;
  return {
    x: normal.x * COS_MAX_OFF_NORMAL - normal.y * sin,
    y: normal.x * sin + normal.y * COS_MAX_OFF_NORMAL,
  };
}

/**
 * Docks an edge onto its real start and end outlines. When an arrowhead would arrive shallower
 * than 62° to the box face (making a chevron side look parallel to the outline), replaces the
 * trajectory with a single smooth convex arch into the clamped approach normal so there is no
 * abrupt hook or S-wiggle near the arrowhead.
 */
export function dockEdgePoints(
  points: readonly Point[],
  startBox: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">,
  endBox: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">,
  startHit: Point,
  endHit: Point,
  startArrow: boolean,
  endArrow: boolean,
): Point[] {
  const inner = points.slice(1, -1);
  const firstInner = inner[0];
  const lastInner = inner.at(-1);
  if (!firstInner || !lastInner) return [...points];
  const chord = Math.hypot(endHit.x - startHit.x, endHit.y - startHit.y);
  if (chord < 1e-6) return [startHit, ...inner, endHit];

  const endDx = lastInner.x - endHit.x;
  const endDy = lastInner.y - endHit.y;
  const endDist = Math.hypot(endDx, endDy);
  const clampedEnd =
    endArrow && endDist > 1e-6
      ? clampToNormal({ x: endDx / endDist, y: endDy / endDist }, faceNormal(endBox, endHit))
      : null;

  const startDx = firstInner.x - startHit.x;
  const startDy = firstInner.y - startHit.y;
  const startDist = Math.hypot(startDx, startDy);
  const clampedStart =
    startArrow && startDist > 1e-6
      ? clampToNormal(
          { x: startDx / startDist, y: startDy / startDist },
          faceNormal(startBox, startHit),
        )
      : null;

  if (!clampedEnd && !clampedStart) return [startHit, ...inner, endHit];

  const handle = Math.min(48, Math.max(12, chord * 0.38));
  const mid = inner[Math.floor(inner.length / 2)] ?? {
    x: (startHit.x + endHit.x) / 2,
    y: (startHit.y + endHit.y) / 2,
  };
  const sideOf = (point: Point) =>
    (endHit.x - startHit.x) * (point.y - startHit.y) -
    (endHit.y - startHit.y) * (point.x - startHit.x);

  const controls: Point[] = [];
  if (clampedStart) {
    controls.push({
      x: startHit.x + clampedStart.x * handle,
      y: startHit.y + clampedStart.y * handle,
    });
  }
  if (clampedEnd) {
    const c2 = {
      x: endHit.x + clampedEnd.x * handle,
      y: endHit.y + clampedEnd.y * handle,
    };
    if (!clampedStart) {
      const startNormal = faceNormal(startBox, startHit);
      const toC2x = c2.x - startHit.x;
      const toC2y = c2.y - startHit.y;
      const toC2Len = Math.hypot(toC2x, toC2y);
      const leavesInward =
        toC2Len > 1e-6 && (toC2x * startNormal.x + toC2y * startNormal.y) / toC2Len < 0.15;
      const midSide = sideOf(mid);
      const c2Side = sideOf(c2);
      const bowHeight = Math.abs(midSide) / chord;
      const c2Height = Math.abs(c2Side) / chord;
      if (leavesInward) {
        // Keep a departure control outside the start face so the docked arch never cuts a corner.
        const outDir =
          startDist > 1e-6 && (startDx * startNormal.x + startDy * startNormal.y) / startDist > 0.15
            ? { x: startDx / startDist, y: startDy / startDist }
            : startNormal;
        controls.push({
          x: startHit.x + outDir.x * Math.min(handle, Math.max(14, startDist)),
          y: startHit.y + outDir.y * Math.min(handle, Math.max(14, startDist)),
        });
      } else if (midSide * c2Side > 0 && bowHeight > c2Height * 0.65) {
        // Keep a gentle same-side midpoint control only when the original curve bowed out further on
        // the same side (e.g. clearing a box or separating mutual edges), avoiding any S-inflection.
        controls.push({
          x: (startHit.x + mid.x * 2 + c2.x) / 4,
          y: (startHit.y + mid.y * 2 + c2.y) / 4,
        });
      }
    }
    controls.push(c2);
  }

  return [startHit, ...controls, endHit];
}

/** How far Mermaid pulls a line's end back from its box where an arrowhead sits. */
const ARROW_PULL = 4;
/** Steps each segment of d3's basis curve is cut into. */
const BASIS_STEPS = 8;

/**
 * The line Mermaid draws through docked points, flattened: each end that carries an arrowhead
 * pulled back `ARROW_PULL` toward its neighbour, then d3's `curveBasis` through them all.
 */
function drawnCurve(points: readonly Point[], startArrow: boolean, endArrow: boolean): Point[] {
  const ends = points.map((point) => ({ ...point }));
  const pull = (at: number, toward: number) => {
    const end = ends[at];
    const next = ends[toward];
    if (!end || !next) return;
    const length = Math.hypot(next.x - end.x, next.y - end.y);
    if (length < 1e-6) return;
    end.x += ((next.x - end.x) / length) * ARROW_PULL;
    end.y += ((next.y - end.y) / length) * ARROW_PULL;
  };
  if (endArrow) pull(ends.length - 1, ends.length - 2);
  if (startArrow) pull(0, 1);
  const first = ends[0];
  const second = ends[1];
  if (ends.length < 3 || !first || !second) return ends;
  // d3 runs a line to a sixth of the way along, then a cubic per point, then a line to the end.
  const out: Point[] = [
    first,
    { x: (5 * first.x + second.x) / 6, y: (5 * first.y + second.y) / 6 },
  ];
  const span = (a: Point, b: Point, c: Point) => {
    const from = out.at(-1) ?? a;
    const one = { x: (2 * a.x + b.x) / 3, y: (2 * a.y + b.y) / 3 };
    const two = { x: (a.x + 2 * b.x) / 3, y: (a.y + 2 * b.y) / 3 };
    const to = { x: (a.x + 4 * b.x + c.x) / 6, y: (a.y + 4 * b.y + c.y) / 6 };
    for (let step = 1; step <= BASIS_STEPS; step++) {
      out.push(cubic(from, one, two, to, step / BASIS_STEPS));
    }
  };
  for (let at = 2; at < ends.length; at++) {
    span(ends[at - 2] ?? first, ends[at - 1] ?? first, ends[at] ?? first);
  }
  const last = ends.at(-1) ?? first;
  span(ends.at(-2) ?? first, last, last);
  out.push(last);
  return out;
}

/**
 * The open chevron drawn at a line's end: its tip 1.6 px past the end, its arms 3.4 px back and
 * 2.6 px to each side, in 1.4 px strokes (see `OPEN_ARROWHEADS` in `mermaidRender.ts`).
 */
const CHEVRON_AHEAD = 1.6;
const CHEVRON_BACK = 3.4;
const CHEVRON_SIDE = 2.6;
const CHEVRON_STROKE = 0.7;
/** Least gap between a label and any arrowhead, so a label's pill never covers part of one. */
const ARROW_CLEAR = 3;
/** Cost of each pixel a label sits away from the middle of its line. */
const DRIFT_COST = 0.5;
/** Shares of a line's length the router tries its label at, nearest the middle first. */
const ROUTE_SHARES = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];

/** The box an arrowhead at `tip`, arriving from `from`, covers, grown by `ARROW_CLEAR`. */
function chevronRect(tip: Point, from: Point): Rect {
  const forward = unit(tip.x - from.x, tip.y - from.y);
  const side = { x: -forward.y, y: forward.x };
  const corners = [
    { x: tip.x + forward.x * CHEVRON_AHEAD, y: tip.y + forward.y * CHEVRON_AHEAD },
    ...[1, -1].map((sign) => ({
      x: tip.x - forward.x * CHEVRON_BACK + side.x * CHEVRON_SIDE * sign,
      y: tip.y - forward.y * CHEVRON_BACK + side.y * CHEVRON_SIDE * sign,
    })),
  ];
  const grow = CHEVRON_STROKE + ARROW_CLEAR;
  return {
    left: Math.min(...corners.map((point) => point.x)) - grow,
    top: Math.min(...corners.map((point) => point.y)) - grow,
    right: Math.max(...corners.map((point) => point.x)) + grow,
    bottom: Math.max(...corners.map((point) => point.y)) + grow,
  };
}

/** The boxes a drawn line's arrowheads cover, given its running lengths. */
function chevronsOf(
  points: readonly Point[],
  lengths: readonly number[],
  startArrow: boolean,
  endArrow: boolean,
): Rect[] {
  const total = lengths.at(-1) ?? 0;
  const start = points[0];
  const end = points.at(-1);
  if (total < 1e-6 || !start || !end) return [];
  const step = Math.min(1, total / 2);
  const chevrons: Rect[] = [];
  if (endArrow) chevrons.push(chevronRect(end, pointAlong(points, lengths, total - step)));
  if (startArrow) chevrons.push(chevronRect(start, pointAlong(points, lengths, step)));
  return chevrons;
}

function finitePositive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function finiteOrZero(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

function unit(dx: number, dy: number): Point {
  const length = Math.hypot(dx, dy);
  return length > 1e-9 ? { x: dx / length, y: dy / length } : { x: 1, y: 0 };
}

/** Distance from a box's centre to its border along the unit direction `(ux, uy)`. */
function rayExtent(width: number, height: number, ux: number, uy: number): number {
  const ax = Math.abs(ux);
  const ay = Math.abs(uy);
  const alongX = ax > 1e-9 ? width / 2 / ax : Number.POSITIVE_INFINITY;
  const alongY = ay > 1e-9 ? height / 2 / ay : Number.POSITIVE_INFINITY;
  const extent = Math.min(alongX, alongY);
  return Number.isFinite(extent) ? extent : 0;
}

/** How far a hexagon's points stand out past its flat top and bottom. */
function hexagonInset(node: Size): number {
  return Math.min(node.height / 4, node.width / 2);
}

/** Distance from a node's centre to its outline along the unit direction `(ux, uy)`. */
function reach(node: Shaped, ux: number, uy: number): number {
  const a = node.width / 2;
  const b = node.height / 2;
  const ax = ux < 0 ? -ux : ux;
  const ay = uy < 0 ? -uy : uy;
  if (node.shape === "box") {
    return rayExtent(node.width, node.height, ax, ay);
  }
  if (node.shape === "hexagon") {
    // A slanted side holds the points where x + slope * y reaches the half width.
    const slope = b > 1e-9 ? hexagonInset(node) / b : 0;
    const along = ax + slope * ay;
    if (along * b >= ay * a) return along > 1e-9 ? a / along : 0;
    return ay > 1e-9 ? b / ay : 0;
  }
  if (node.shape === "diamond") {
    const inverse = ax / a + ay / b;
    return inverse > 1e-9 ? 1 / inverse : 0;
  }
  const rx = ax / a;
  const ry = ay / b;
  const inverse = Math.sqrt(rx * rx + ry * ry);
  return inverse > 1e-9 ? 1 / inverse : 0;
}

/** Half the length of a node's shadow on the unit direction `(ux, uy)`. */
function support(node: Shaped, ux: number, uy: number): number {
  const a = node.width / 2;
  const b = node.height / 2;
  const ax = ux < 0 ? -ux : ux;
  const ay = uy < 0 ? -uy : uy;
  if (node.shape === "box") return a * ax + b * ay;
  if (node.shape === "hexagon") return Math.max(a * ax, (a - hexagonInset(node)) * ax + b * ay);
  if (node.shape === "diamond") return Math.max(a * ax, b * ay);
  const sx = a * ax;
  const sy = b * ay;
  return Math.sqrt(sx * sx + sy * sy);
}

/** A node's outline as a convex polygon, grown by `grow` on every side. */
function outlineOf(node: Shaped & Point, grow: number): Point[] {
  const a = node.width / 2 + grow;
  const b = node.height / 2 + grow;
  if (node.shape === "hexagon") {
    const half = node.height / 2;
    const slope = half > 1e-9 ? hexagonInset(node) / half : 0;
    const side = node.width / 2 + grow * Math.hypot(1, slope);
    const corner = Math.max(0, side - slope * b);
    return [
      { x: node.x + side, y: node.y },
      { x: node.x + corner, y: node.y + b },
      { x: node.x - corner, y: node.y + b },
      { x: node.x - side, y: node.y },
      { x: node.x - corner, y: node.y - b },
      { x: node.x + corner, y: node.y - b },
    ];
  }
  if (node.shape === "diamond") {
    const slope = Math.hypot(node.width, node.height) / 2;
    const da = (grow * slope) / (node.height / 2 || 1);
    const db = (grow * slope) / (node.width / 2 || 1);
    return [
      { x: node.x + node.width / 2 + da, y: node.y },
      { x: node.x, y: node.y + node.height / 2 + db },
      { x: node.x - node.width / 2 - da, y: node.y },
      { x: node.x, y: node.y - node.height / 2 - db },
    ];
  }
  if (node.shape === "ellipse") {
    const sides = 12;
    const out = 1 / Math.cos(Math.PI / sides);
    return Array.from({ length: sides }, (_, at) => {
      const angle = (2 * Math.PI * at) / sides;
      return { x: node.x + Math.cos(angle) * a * out, y: node.y + Math.sin(angle) * b * out };
    });
  }
  return [
    { x: node.x - a, y: node.y - b },
    { x: node.x + a, y: node.y - b },
    { x: node.x + a, y: node.y + b },
    { x: node.x - a, y: node.y + b },
  ];
}

interface BoundedPolygon {
  points: Point[];
  bounds: Rect;
}

function boundedOutlineOf(node: Shaped & Point, grow: number): BoundedPolygon {
  const points = outlineOf(node, grow);
  return { points, bounds: polylineBounds(points) };
}

function insidePolygon(polygon: BoundedPolygon, point: Point): boolean {
  const { bounds, points } = polygon;
  if (
    point.x <= bounds.left ||
    point.x >= bounds.right ||
    point.y <= bounds.top ||
    point.y >= bounds.bottom
  ) {
    return false;
  }
  let sign = 0;
  const count = points.length;
  for (let at = 0; at < count; at += 1) {
    const corner = points[at];
    const next = points[at + 1 === count ? 0 : at + 1];
    if (!corner || !next) continue;
    const side = Math.sign(turn(corner, next, point));
    if (side === 0) return false;
    if (sign === 0) sign = side;
    else if (side !== sign) return false;
  }
  return true;
}

function segmentHitsPolygon(p: Point, q: Point, polygon: BoundedPolygon): boolean {
  const { bounds, points } = polygon;
  if (
    (p.x < bounds.left && q.x < bounds.left) ||
    (p.x > bounds.right && q.x > bounds.right) ||
    (p.y < bounds.top && q.y < bounds.top) ||
    (p.y > bounds.bottom && q.y > bounds.bottom)
  ) {
    return false;
  }
  if (insidePolygon(polygon, p) || insidePolygon(polygon, q)) return true;
  const count = points.length;
  for (let at = 0; at < count; at += 1) {
    const corner = points[at];
    const next = points[at + 1 === count ? 0 : at + 1];
    if (corner && next && segmentsCross(p, q, corner, next)) return true;
  }
  return false;
}

function rectAround(x: number, y: number, width: number, height: number, inflate = 0): Rect {
  return {
    left: x - width / 2 - inflate,
    top: y - height / 2 - inflate,
    right: x + width / 2 + inflate,
    bottom: y + height / 2 + inflate,
  };
}

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

function inside(rect: Rect, point: Point): boolean {
  return point.x > rect.left && point.x < rect.right && point.y > rect.top && point.y < rect.bottom;
}

/** Liang–Barsky clipping: whether a stretch of the segment lies inside the rectangle. */
function segmentHitsRect(p: Point, q: Point, rect: Rect): boolean {
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  let enter = 0;
  let leave = 1;
  if (dx === 0) {
    if (p.x - rect.left < 0 || rect.right - p.x < 0) return false;
  } else {
    const atLeft = (p.x - rect.left) / -dx;
    if (-dx < 0) {
      if (atLeft > leave) return false;
      if (atLeft > enter) enter = atLeft;
    } else {
      if (atLeft < enter) return false;
      if (atLeft < leave) leave = atLeft;
    }
    const atRight = (rect.right - p.x) / dx;
    if (dx < 0) {
      if (atRight > leave) return false;
      if (atRight > enter) enter = atRight;
    } else {
      if (atRight < enter) return false;
      if (atRight < leave) leave = atRight;
    }
  }
  if (dy === 0) {
    if (p.y - rect.top < 0 || rect.bottom - p.y < 0) return false;
  } else {
    const atTop = (p.y - rect.top) / -dy;
    if (-dy < 0) {
      if (atTop > leave) return false;
      if (atTop > enter) enter = atTop;
    } else {
      if (atTop < enter) return false;
      if (atTop < leave) leave = atTop;
    }
    const atBottom = (rect.bottom - p.y) / dy;
    if (dy < 0) {
      if (atBottom > leave) return false;
      if (atBottom > enter) enter = atBottom;
    } else {
      if (atBottom < enter) return false;
      if (atBottom < leave) leave = atBottom;
    }
  }
  return enter < leave;
}

function turn(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  if (
    Math.max(a.x, b.x) < Math.min(c.x, d.x) ||
    Math.max(c.x, d.x) < Math.min(a.x, b.x) ||
    Math.max(a.y, b.y) < Math.min(c.y, d.y) ||
    Math.max(c.y, d.y) < Math.min(a.y, b.y)
  ) {
    return false;
  }
  const d1 = turn(c, d, a);
  const d2 = turn(c, d, b);
  if (!(d1 * d2 < 0)) return false;
  const d3 = turn(a, b, c);
  const d4 = turn(a, b, d);
  return d3 * d4 < 0;
}

function segments(path: readonly Point[]): [Point, Point][] {
  const count = path.length - 1;
  if (count <= 0) return [];
  const out: [Point, Point][] = [];
  for (let at = 0; at < count; at += 1) {
    const point = path[at];
    const next = path[at + 1];
    if (point && next) out.push([point, next]);
  }
  return out;
}

function boundsOf(boxes: readonly { x: number; y: number; width: number; height: number }[]): Rect {
  const rect = {
    left: Number.POSITIVE_INFINITY,
    top: Number.POSITIVE_INFINITY,
    right: Number.NEGATIVE_INFINITY,
    bottom: Number.NEGATIVE_INFINITY,
  };
  for (const box of boxes) {
    rect.left = Math.min(rect.left, box.x - box.width / 2);
    rect.top = Math.min(rect.top, box.y - box.height / 2);
    rect.right = Math.max(rect.right, box.x + box.width / 2);
    rect.bottom = Math.max(rect.bottom, box.y + box.height / 2);
  }
  return Number.isFinite(rect.left) ? rect : { left: 0, top: 0, right: 0, bottom: 0 };
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

// ---------------------------------------------------------------------------------------------
// One level: the direct members of a group, or the top-level nodes.

interface LevelLink {
  from: number;
  to: number;
  labelWidth: number;
  labelHeight: number;
}

interface LevelNode {
  index: number;
  width: number;
  height: number;
  halfW: number;
  halfH: number;
  invHalfW: number;
  invHalfH: number;
  hexFlatHalf: number;
  hexSlope: number;
  shape: Outline;
  x: number;
  y: number;
  out: LevelEdge[];
  in: LevelEdge[];
  neighbours: LevelNode[];
  rank: number;
  band: number;
  flowX: number;
  flowY: number;
  pairs: Pair[];
}

interface LevelEdge {
  from: LevelNode;
  to: LevelNode;
  labelWidth: number;
  labelHeight: number;
  back: boolean;
}

interface Pair {
  a: LevelNode;
  b: LevelNode;
  hops: number;
  weight: number;
  labelWidth: number;
  labelHeight: number;
  baseGap: number;
  labelBase: number;
  betweenHalfW: number;
  betweenHalfH: number;
}

interface FlowConstraint {
  other: LevelNode;
  horizontal: boolean;
  dir: number;
  separation: number;
  targetDelta: number;
}

const labelled = (edge: { labelWidth: number; labelHeight: number }) =>
  edge.labelWidth > 0 && edge.labelHeight > 0;

/** Marks the edges that close a cycle, walking from the sources first, and returns visit order. */
function markBackEdges(nodes: readonly LevelNode[]): LevelNode[] {
  const state = new Map<LevelNode, "open" | "done">();
  const visited: LevelNode[] = [];
  const sources = nodes.filter((node) => node.in.every((edge) => edge.from === node));
  for (const start of [...sources, ...nodes]) {
    if (state.has(start)) continue;
    state.set(start, "open");
    visited.push(start);
    const stack = [{ node: start, next: 0 }];
    for (let top = stack.at(-1); top; top = stack.at(-1)) {
      const edge = top.node.out[top.next];
      if (!edge) {
        state.set(top.node, "done");
        stack.pop();
        continue;
      }
      top.next += 1;
      const seen = state.get(edge.to);
      if (seen === "open") edge.back = true;
      else if (seen === undefined) {
        state.set(edge.to, "open");
        visited.push(edge.to);
        stack.push({ node: edge.to, next: 0 });
      }
    }
  }
  return visited;
}

/** Longest-path ranks over the forward edges; extra sources move down next to what they feed. */
function assignRanks(nodes: readonly LevelNode[], primary: LevelNode | undefined): void {
  const waiting = new Map<LevelNode, number>();
  for (const node of nodes) {
    node.rank = 0;
    waiting.set(node, node.in.filter((edge) => !edge.back).length);
  }
  const queue = nodes.filter((node) => waiting.get(node) === 0);
  for (const node of queue) {
    for (const edge of node.out) {
      if (edge.back) continue;
      edge.to.rank = Math.max(edge.to.rank, node.rank + 1);
      const left = (waiting.get(edge.to) ?? 1) - 1;
      waiting.set(edge.to, left);
      if (left === 0) queue.push(edge.to);
    }
  }
  for (const node of nodes) {
    if (node === primary || node.in.some((edge) => !edge.back)) continue;
    const next = node.out.filter((edge) => !edge.back).map((edge) => edge.to.rank);
    if (next.length > 0) node.rank = Math.max(node.rank, Math.min(...next) - 1);
  }
}

function neighboursOf(node: LevelNode): LevelNode[] {
  return [
    ...new Set([...node.out.map((edge) => edge.to), ...node.in.map((edge) => edge.from)]),
  ].filter((other) => other !== node);
}

function splitComponents(visited: readonly LevelNode[]): LevelNode[][] {
  const order = new Map(visited.map((node, at) => [node, at]));
  const seen = new Set<LevelNode>();
  const components: LevelNode[][] = [];
  for (const start of visited) {
    if (seen.has(start)) continue;
    seen.add(start);
    const members = [start];
    for (const node of members) {
      for (const other of node.neighbours) {
        if (seen.has(other)) continue;
        seen.add(other);
        members.push(other);
      }
    }
    members.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    components.push(members);
  }
  return components;
}

/** Orders each rank by the barycentre of its neighbours in the ranks before, then after. */
function orderLayers(layers: LevelNode[][]): void {
  const position = new Map<LevelNode, number>();
  const index = (layer: LevelNode[]) =>
    layer.forEach((node, at) => position.set(node, at - (layer.length - 1) / 2));
  layers.forEach(index);
  for (let sweep = 0; sweep < 6; sweep++) {
    const down = sweep % 2 === 0;
    for (const layer of down ? layers : [...layers].reverse()) {
      const keyed = layer.map((node, at) => {
        const across = [...node.out.map((edge) => edge.to), ...node.in.map((edge) => edge.from)]
          .filter((other) => (down ? other.rank < node.rank : other.rank > node.rank))
          .map((other) => position.get(other) ?? 0);
        const key = across.length > 0 ? sum(across) / across.length : at - (layer.length - 1) / 2;
        return { node, key, at };
      });
      keyed.sort((a, b) => a.key - b.key || a.at - b.at);
      layer.splice(0, layer.length, ...keyed.map((item) => item.node));
      index(layer);
    }
  }
}

function splitBands(thickness: number[], after: number[], count: number): number[][] {
  const total = sum(thickness) + sum(after.slice(0, -1));
  const bands: number[][] = Array.from({ length: count }, () => []);
  let cursor = 0;
  thickness.forEach((size, rank) => {
    const band = Math.min(count - 1, Math.floor(((cursor + size / 2) / total) * count));
    bands[band]?.push(rank);
    cursor += size + (after[rank] ?? 0);
  });
  return bands.filter((band) => band.length > 0);
}

/**
 * Lays ranks out along the flow and folds a long run of ranks into a snake of bands, so a long
 * chain starts out packed instead of as a ribbon or a tower. Returns the number of bands.
 */
function seedPositions(members: readonly LevelNode[], settings: Settings): number {
  const { horizontal, gap, edgeGap, aspect } = settings;
  const along = (node: LevelNode) => (horizontal ? node.width : node.height);
  const across = (node: LevelNode) => (horizontal ? node.height : node.width);
  const lowest = Math.min(...members.map((node) => node.rank));
  const byRank = new Map<number, LevelNode[]>();
  for (const node of members) {
    const layer = byRank.get(node.rank - lowest);
    if (layer) layer.push(node);
    else byRank.set(node.rank - lowest, [node]);
  }
  const layers = [...byRank.entries()].sort((a, b) => a[0] - b[0]).map(([, layer]) => layer);
  orderLayers(layers);

  const thickness = layers.map((layer) => Math.max(...layer.map(along)));
  const breadth = layers.map((layer) => sum(layer.map(across)) + gap * (layer.length - 1));
  const after = layers.map((layer) => {
    let room = edgeGap;
    for (const node of layer) {
      for (const edge of node.out) {
        if (edge.back || !labelled(edge)) continue;
        room = Math.max(room, (horizontal ? edge.labelWidth : edge.labelHeight) + LABEL_MARGIN * 2);
      }
    }
    return room;
  });
  const bandGap = edgeGap + 18;
  const bandLength = (band: number[]) =>
    sum(band.map((rank) => thickness[rank] ?? 0)) +
    sum(band.slice(0, -1).map((rank) => after[rank] ?? 0));
  const bandBreadth = (band: number[]) => Math.max(...band.map((rank) => breadth[rank] ?? 0));

  let best = { bands: [layers.map((_, rank) => rank)], cost: Number.POSITIVE_INFINITY };
  for (let count = 1; count <= Math.min(layers.length, 8); count++) {
    const bands = splitBands(thickness, after, count);
    const length = Math.max(...bands.map(bandLength));
    const spread = sum(bands.map(bandBreadth)) + bandGap * (bands.length - 1);
    const width = horizontal ? length : spread;
    const height = horizontal ? spread : length;
    const cost =
      Math.abs(Math.log(width / Math.max(1, height) / aspect)) + FOLD_COST * (bands.length - 1);
    if (cost < best.cost - 1e-9) best = { bands, cost };
  }

  let crossStart = 0;
  let flowStart = 0;
  best.bands.forEach((band, bandIndex) => {
    const direction = bandIndex % 2 === 0 ? 1 : -1;
    const wide = bandBreadth(band);
    let cursor = flowStart;
    band.forEach((rank, at) => {
      const layer = layers[rank] ?? [];
      const size = thickness[rank] ?? 0;
      const centre = cursor + (direction * size) / 2;
      let offset = crossStart + (wide - (breadth[rank] ?? 0)) / 2;
      for (const node of layer) {
        const middle = offset + across(node) / 2;
        node.x = horizontal ? centre : middle;
        node.y = horizontal ? middle : centre;
        node.band = bandIndex;
        node.flowX = horizontal ? direction : 0;
        node.flowY = horizontal ? 0 : direction;
        offset += across(node) + gap;
      }
      cursor += direction * (size + (at < band.length - 1 ? (after[rank] ?? 0) : 0));
    });
    flowStart = cursor;
    crossStart += wide + bandGap;
  });
  return best.bands.length;
}

function reachLevel(node: LevelNode, ax: number, ay: number): number {
  const a = node.halfW;
  const b = node.halfH;
  if (node.shape === "box") {
    return ax * b >= ay * a ? a / ax : b / ay;
  }
  if (node.shape === "hexagon") {
    const along = ax + node.hexSlope * ay;
    return along * b >= ay * a ? a / along : b / ay;
  }
  if (node.shape === "diamond") {
    return 1 / (ax * node.invHalfW + ay * node.invHalfH);
  }
  const rx = ax * node.invHalfW;
  const ry = ay * node.invHalfH;
  return 1 / Math.sqrt(rx * rx + ry * ry);
}

function supportLevel(node: LevelNode, ax: number, ay: number): number {
  const a = node.halfW;
  const b = node.halfH;
  if (node.shape === "box") return a * ax + b * ay;
  if (node.shape === "hexagon") return Math.max(a * ax, node.hexFlatHalf * ax + b * ay);
  if (node.shape === "diamond") return Math.max(a * ax, b * ay);
  const sx = a * ax;
  const sy = b * ay;
  return Math.sqrt(sx * sx + sy * sy);
}

/** Stress pairs up to `STRESS_HOPS` apart, with invariant spacing terms precomputed. */
function buildPairs(members: readonly LevelNode[], settings: Settings): void {
  const order = new Map(members.map((node, at) => [node, at]));
  let totalHalfW = 0;
  let totalHalfH = 0;
  for (const node of members) {
    node.pairs = [];
    totalHalfW += node.halfW;
    totalHalfH += node.halfH;
  }
  const meanHalfW = totalHalfW / members.length;
  const meanHalfH = totalHalfH / members.length;

  for (const source of members) {
    const sourceOrder = order.get(source) ?? 0;
    const sourceDegree = source.out.length + source.in.length;
    const hops = new Map<LevelNode, number>([[source, 0]]);
    const queue = [source];
    for (const node of queue) {
      const distance = hops.get(node) ?? 0;
      if (distance >= STRESS_HOPS) continue;
      for (const other of node.neighbours) {
        if (hops.has(other)) continue;
        hops.set(other, distance + 1);
        queue.push(other);
      }
    }
    for (const [target, distance] of hops) {
      if ((order.get(target) ?? 0) <= sourceOrder) continue;
      let count = 0;
      let labelWidth = 0;
      let labelHeight = 0;
      let baseGap: number;
      let labelBase = 0;
      let betweenHalfW = 0;
      let betweenHalfH = 0;
      if (distance === 1) {
        for (const edge of source.out) {
          if (edge.to !== target) continue;
          count += 1;
          if (edge.labelWidth > 0 && edge.labelHeight > 0) {
            if (edge.labelWidth > labelWidth) labelWidth = edge.labelWidth;
            if (edge.labelHeight > labelHeight) labelHeight = edge.labelHeight;
          }
        }
        for (const edge of target.out) {
          if (edge.to !== source) continue;
          count += 1;
          if (edge.labelWidth > 0 && edge.labelHeight > 0) {
            if (edge.labelWidth > labelWidth) labelWidth = edge.labelWidth;
            if (edge.labelHeight > labelHeight) labelHeight = edge.labelHeight;
          }
        }
        // A hub's neighbours stand further off, leaving lanes for the edges that reach it.
        const crowd = Math.max(0, sourceDegree + target.out.length + target.in.length - 5);
        const extra = (count > 1 ? 12 : 0) + crowd * HUB_ROOM;
        baseGap = settings.edgeGap + extra;
        labelBase = LABEL_MARGIN * 2 + extra;
      } else {
        baseGap = distance * settings.edgeGap;
        const betweenScale = (distance - 1) * 1.8;
        betweenHalfW = betweenScale * meanHalfW;
        betweenHalfH = betweenScale * meanHalfH;
      }
      const pair: Pair = {
        a: source,
        b: target,
        hops: distance,
        weight: distance === 1 ? 1 : 0.28 / distance ** 2,
        labelWidth,
        labelHeight,
        baseGap,
        labelBase,
        betweenHalfW,
        betweenHalfH,
      };
      source.pairs.push(pair);
      target.pairs.push(pair);
    }
  }
}

function idealDistance(pair: Pair, ax: number, ay: number): number {
  const ends = reachLevel(pair.a, ax, ay) + reachLevel(pair.b, ax, ay);
  if (pair.hops === 1) {
    if (pair.labelWidth > 0) {
      const labelSpan = pair.labelBase + pair.labelWidth * ax + pair.labelHeight * ay;
      return ends + (labelSpan > pair.baseGap ? labelSpan : pair.baseGap);
    }
    return ends + pair.baseGap;
  }
  const between =
    ax * pair.betweenHalfH >= ay * pair.betweenHalfW
      ? pair.betweenHalfW / ax
      : pair.betweenHalfH / ay;
  return ends + pair.baseGap + between;
}

/**
 * Pushes overlapping boxes apart along the axis that frees them soonest. Returns whether the
 * last pass found nothing to fix.
 */
function separate(nodes: readonly LevelNode[], gap: number, passes: number): boolean {
  const count = nodes.length;
  for (let pass = 0; pass < passes; pass++) {
    let moved = false;
    for (let at = 0; at < count; at += 1) {
      const a = nodes[at];
      if (!a) continue;
      const aGapW = a.halfW + gap;
      const aGapH = a.halfH + gap;
      for (let other = at + 1; other < count; other += 1) {
        const b = nodes[other];
        if (!b) continue;
        const dx = b.x - a.x;
        const overX = aGapW + b.halfW - (dx < 0 ? -dx : dx);
        if (overX <= 1e-6) continue;
        const dy = b.y - a.y;
        const overY = aGapH + b.halfH - (dy < 0 ? -dy : dy);
        if (overY <= 1e-6) continue;
        moved = true;
        if (overX < overY) {
          const sign = dx > 0 || (dx === 0 && a.index < b.index) ? 1 : -1;
          const shift = sign * (overX + 0.01) * 0.5;
          a.x -= shift;
          b.x += shift;
        } else {
          const sign = dy > 0 || (dy === 0 && a.index < b.index) ? 1 : -1;
          const shift = sign * (overY + 0.01) * 0.5;
          a.y -= shift;
          b.y += shift;
        }
      }
    }
    if (!moved) return true;
  }
  return false;
}

function crowds(a: LevelNode, b: LevelNode, gap: number): boolean {
  return (
    Math.abs(a.x - b.x) < a.halfW + b.halfW + gap - 1e-6 &&
    Math.abs(a.y - b.y) < a.halfH + b.halfH + gap - 1e-6
  );
}

/** Separates until clean; if that stalls, drops each crowded box below what it hits. */
function settle(nodes: readonly LevelNode[], gap: number): void {
  if (separate(nodes, gap, 400)) return;
  const placed: LevelNode[] = [];
  const order = [...nodes].sort((a, b) => a.y - b.y || a.x - b.x || a.index - b.index);
  for (const node of order) {
    for (let hit = placed.find((other) => crowds(other, node, gap)); hit;) {
      node.y = hit.y + hit.halfH + node.halfH + gap;
      hit = placed.find((other) => crowds(other, node, gap));
    }
    placed.push(node);
  }
}

function relax(
  members: readonly LevelNode[],
  primary: LevelNode,
  bands: number,
  settings: Settings,
  sweeps = SWEEPS,
  lanePasses = LANE_PASSES,
): void {
  const memberCount = members.length;
  const pullTop = bands > 1 || !settings.horizontal;
  const pullLeft = bands > 1 || settings.horizontal;
  const hasOthers = memberCount > 1;
  const edges: LevelEdge[] = [];
  const flowsByNode: FlowConstraint[][] = [];
  let maxHalfW = 0;
  let maxHalfH = 0;
  const halfEdgeGap = settings.edgeGap * 0.5;
  for (const node of members) {
    if (node.halfW > maxHalfW) maxHalfW = node.halfW;
    if (node.halfH > maxHalfH) maxHalfH = node.halfH;
    const nodeFlows: FlowConstraint[] = [];
    for (const edge of node.out) {
      if (edge.to !== node) edges.push(edge);
      if (edge.back || edge.from === edge.to || edge.from.band !== edge.to.band) continue;
      const fx = edge.from.flowX;
      const horizontal = fx !== 0;
      const axis = horizontal ? fx : edge.from.flowY;
      const separation =
        FLOW_SEPARATION *
          (horizontal ? edge.from.halfW + edge.to.halfW : edge.from.halfH + edge.to.halfH) +
        halfEdgeGap;
      const dir = -axis;
      nodeFlows.push({
        other: edge.to,
        horizontal,
        dir,
        separation,
        targetDelta: separation * dir,
      });
    }
    for (const edge of node.in) {
      if (edge.back || edge.from === edge.to || edge.from.band !== edge.to.band) continue;
      const fx = edge.from.flowX;
      const horizontal = fx !== 0;
      const axis = horizontal ? fx : edge.from.flowY;
      const separation =
        FLOW_SEPARATION *
          (horizontal ? edge.from.halfW + edge.to.halfW : edge.from.halfH + edge.to.halfH) +
        halfEdgeGap;
      nodeFlows.push({
        other: edge.from,
        horizontal,
        dir: axis,
        separation,
        targetDelta: separation * axis,
      });
    }
    flowsByNode.push(nodeFlows);
  }

  const prevX = new Float64Array(memberCount);
  const prevY = new Float64Array(memberCount);
  let stableSweeps = 0;

  for (let sweep = 0; sweep < sweeps; sweep++) {
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let entryTop = Number.POSITIVE_INFINITY;
    let entryLeft = Number.POSITIVE_INFINITY;
    let sumPrevX = 0;
    let sumPrevY = 0;
    for (let i = 0; i < memberCount; i += 1) {
      const node = members[i];
      if (!node) continue;
      const nx = node.x;
      const ny = node.y;
      prevX[i] = nx;
      prevY[i] = ny;
      sumPrevX += nx;
      sumPrevY += ny;
      const left = nx - node.halfW;
      const right = nx + node.halfW;
      const top = ny - node.halfH;
      const bottom = ny + node.halfH;
      if (left < minX) minX = left;
      if (right > maxX) maxX = right;
      if (top < minY) minY = top;
      if (bottom > maxY) maxY = bottom;
      if (node !== primary) {
        if (top < entryTop) entryTop = top;
        if (left < entryLeft) entryLeft = left;
      }
    }

    const centreX = (minX + maxX) * 0.5;
    const centreY = (minY + maxY) * 0.5;
    const ratio = (maxX - minX) / Math.max(1, maxY - minY);
    const pullX =
      ASPECT_WEIGHT * (ratio > settings.aspect ? Math.min(4, ratio / settings.aspect) : 0.5);
    const pullY =
      ASPECT_WEIGHT * (ratio < settings.aspect ? Math.min(4, settings.aspect / ratio) : 0.5);

    for (let i = 0; i < memberCount; i += 1) {
      const node = members[i];
      if (!node) continue;
      let sumX = pullX * centreX;
      let sumY = pullY * centreY;
      let weightX = pullX;
      let weightY = pullY;
      for (const pair of node.pairs) {
        const other = pair.a === node ? pair.b : pair.a;
        let dx = node.x - other.x;
        let dy = node.y - other.y;
        let distSq = dx * dx + dy * dy;
        let dist =
          Number.isFinite(distSq) && distSq > 1e-300 ? Math.sqrt(distSq) : Math.hypot(dx, dy);
        if (dist < 1e-6) {
          dx = node.index < other.index ? -1 : 1;
          dy = 0.5;
          distSq = dx * dx + dy * dy;
          dist = Math.sqrt(distSq);
        }
        const invDist = 1 / dist;
        const ux = dx * invDist;
        const uy = dy * invDist;
        const ideal = idealDistance(pair, ux < 0 ? -ux : ux, uy < 0 ? -uy : uy);
        sumX += pair.weight * (other.x + ideal * ux);
        sumY += pair.weight * (other.y + ideal * uy);
        weightX += pair.weight;
        weightY += pair.weight;
      }
      const nodeFlows = flowsByNode[i];
      if (nodeFlows) {
        for (const flow of nodeFlows) {
          if (flow.horizontal) {
            if ((node.x - flow.other.x) * flow.dir < flow.separation) {
              sumX += FLOW_WEIGHT * (flow.other.x + flow.targetDelta);
              weightX += FLOW_WEIGHT;
            }
          } else if ((node.y - flow.other.y) * flow.dir < flow.separation) {
            sumY += FLOW_WEIGHT * (flow.other.y + flow.targetDelta);
            weightY += FLOW_WEIGHT;
          }
        }
      }
      if (node === primary && hasOthers) {
        const top = entryTop + node.halfH;
        const left = entryLeft + node.halfW;
        if (pullTop && node.y > top) {
          sumY += ENTRY_WEIGHT * top;
          weightY += ENTRY_WEIGHT;
        }
        if (pullLeft && node.x > left) {
          sumX += ENTRY_WEIGHT * left;
          weightX += ENTRY_WEIGHT;
        }
      }
      node.x = sumX / weightX;
      node.y = sumY / weightY;
    }
    const lanesMoved = clearEdgeLanes(members, edges, settings.gap, maxHalfW, maxHalfH);
    const separated = separate(members, settings.gap, 1);

    // Measure relative shape change (excluding rigid-body drift normalised away after layout).
    let sumNextX = 0;
    let sumNextY = 0;
    for (const node of members) {
      sumNextX += node.x;
      sumNextY += node.y;
    }
    const driftX = (sumNextX - sumPrevX) / memberCount;
    const driftY = (sumNextY - sumPrevY) / memberCount;
    let maxMoveSq = 0;
    for (let i = 0; i < memberCount; i += 1) {
      const node = members[i];
      if (!node) continue;
      const moveX = node.x - (prevX[i] ?? 0) - driftX;
      const moveY = node.y - (prevY[i] ?? 0) - driftY;
      const moveSq = moveX * moveX + moveY * moveY;
      if (moveSq > maxMoveSq) maxMoveSq = moveSq;
    }
    if (!lanesMoved && separated && maxMoveSq < RELAX_STOP_SQ) {
      stableSweeps += 1;
      if (stableSweeps >= RELAX_STABLE_SWEEPS) break;
    } else {
      stableSweeps = 0;
    }
  }
  for (let pass = 0; pass < lanePasses; pass++) {
    const lanesMoved = clearEdgeLanes(members, edges, settings.gap, maxHalfW, maxHalfH);
    const separated = separate(members, settings.gap, 1);
    if (!lanesMoved && separated) break;
  }
}

/**
 * Moves each box off the straight line of any edge it does not end, and the edge's ends the
 * other way, so edges have a clear lane before they are routed. A labelled edge's ends also move
 * apart until the label fits between them. Returns whether any push exceeded `LANE_STOP_PUSH`.
 */
function clearEdgeLanes(
  members: readonly LevelNode[],
  edges: readonly LevelEdge[],
  gap: number,
  maxHalfW: number,
  maxHalfH: number,
): boolean {
  let moved = false;
  for (const edge of edges) {
    const { from, to } = edge;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = dx * dx + dy * dy;
    if (length < 1e-6) continue;
    const span = Math.sqrt(length);
    const invSpan = 1 / span;
    const ux = dx * invSpan;
    const uy = dy * invSpan;
    const ax = ux < 0 ? -ux : ux;
    const ay = uy < 0 ? -uy : uy;
    const hasEdgeLabel = edge.labelWidth > 0;
    const labelAlong = hasEdgeLabel ? edge.labelWidth * ax + edge.labelHeight * ay : 0;
    if (hasEdgeLabel) {
      const room = span - reachLevel(from, ax, ay) - reachLevel(to, ax, ay);
      const need = labelAlong + LABEL_MARGIN * 2;
      if (room < need) {
        const push = (need - room) * LANE_PUSH * 0.5;
        if (push > LANE_STOP_PUSH) moved = true;
        from.x -= ux * push;
        from.y -= uy * push;
        to.x += ux * push;
        to.y += uy * push;
      }
    }
    const perpX = -uy;
    const perpY = ux;
    const labelAcross = hasEdgeLabel ? edge.labelWidth * ay + edge.labelHeight * ax : 0;
    const maxRoom = hasEdgeLabel ? Math.max(gap, labelAcross * 0.5 + LABEL_MARGIN * 0.5) : gap;
    const p0x = from.x + 0.02 * dx;
    const p1x = from.x + 0.98 * dx;
    const p0y = from.y + 0.02 * dy;
    const p1y = from.y + 0.98 * dy;
    let segMinX = p0x < p1x ? p0x : p1x;
    let segMaxX = p0x > p1x ? p0x : p1x;
    let segMinY = p0y < p1y ? p0y : p1y;
    let segMaxY = p0y > p1y ? p0y : p1y;
    const broadPad = maxHalfW * ay + maxHalfH * ax + maxRoom;
    const broadPadX = broadPad * ay + 1e-6;
    const broadPadY = broadPad * ax + 1e-6;
    let broadMinX = segMinX - broadPadX;
    let broadMaxX = segMaxX + broadPadX;
    let broadMinY = segMinY - broadPadY;
    let broadMaxY = segMaxY + broadPadY;
    const invLength = 1 / length;

    for (const node of members) {
      if (node === from || node === to) continue;
      const nx = node.x;
      const ny = node.y;
      if (nx < broadMinX || nx > broadMaxX || ny < broadMinY || ny > broadMaxY) continue;
      const boxHalf = node.halfW * ay + node.halfH * ax;
      const maxNeed = boxHalf + maxRoom;
      const padX = maxNeed * ay + 1e-6;
      if (nx < segMinX - padX || nx > segMaxX + padX) continue;
      const padY = maxNeed * ax + 1e-6;
      if (ny < segMinY - padY || ny > segMaxY + padY) continue;

      const rx = nx - from.x;
      const ry = ny - from.y;
      const along = (rx * dx + ry * dy) * invLength;
      if (along <= 0.02 || along >= 0.98) continue;
      const signed = rx * perpX + ry * perpY;
      const absSigned = signed < 0 ? -signed : signed;
      const bodyHalf = node.shape === "box" ? boxHalf : supportLevel(node, ay, ax);
      if (absSigned >= bodyHalf + maxRoom) continue;

      // When a node straddles a non-incident edge, push it toward the side where its own
      // neighbours sit so clearing the lane does not force its edges to cross back over.
      let sideSign = signed > 1e-6 ? 1 : signed < -1e-6 ? -1 : 1;
      if (absSigned < bodyHalf * 0.65) {
        let neighbourBias = 0;
        for (const other of node.neighbours) {
          if (other === from || other === to) continue;
          const otherSide = (other.x - from.x) * perpX + (other.y - from.y) * perpY;
          if (otherSide > 1e-6) neighbourBias += 1;
          else if (otherSide < -1e-6) neighbourBias -= 1;
        }
        if (neighbourBias !== 0) sideSign = neighbourBias > 0 ? 1 : -1;
      }
      const distance = signed * sideSign;
      const beside =
        hasEdgeLabel &&
        Math.abs(along - 0.5) * span < labelAlong * 0.5 + supportLevel(node, ax, ay);
      // A box beside the middle of a labelled edge also leaves room for half the label.
      const room = beside ? maxRoom : gap;
      const need = bodyHalf + room;
      if (distance >= need) continue;
      const push = (need - distance) * LANE_PUSH;
      if (push > LANE_STOP_PUSH) moved = true;
      const awayX = perpX * sideSign;
      const awayY = perpY * sideSign;
      node.x += awayX * push;
      node.y += awayY * push;
      const shiftX = awayX * push * 0.25;
      const shiftY = awayY * push * 0.25;
      from.x -= shiftX;
      from.y -= shiftY;
      to.x -= shiftX;
      to.y -= shiftY;
      segMinX -= shiftX;
      segMaxX -= shiftX;
      segMinY -= shiftY;
      segMaxY -= shiftY;
      broadMinX -= shiftX;
      broadMaxX -= shiftX;
      broadMinY -= shiftY;
      broadMaxY -= shiftY;
    }
  }
  return moved;
}

/** Shelf-packs disconnected pieces, the one holding the entry first. */
function packComponents(components: readonly LevelNode[][], settings: Settings): void {
  if (components.length <= 1) return;
  const spacing = settings.gap * 2;
  const boxes = components.map((members) => boundsOf(members));
  const area = sum(
    boxes.map((box) => (box.right - box.left + spacing) * (box.bottom - box.top + spacing)),
  );
  const widest = Math.max(...boxes.map((box) => box.right - box.left));
  const rowWidth = Math.max(widest, Math.sqrt(area * settings.aspect));
  let x = 0;
  let y = 0;
  let rowHeight = 0;
  components.forEach((members, at) => {
    const box = boxes[at];
    if (!box) return;
    const width = box.right - box.left;
    const height = box.bottom - box.top;
    if (x > 0 && x + width > rowWidth) {
      x = 0;
      y += rowHeight + spacing;
      rowHeight = 0;
    }
    for (const node of members) {
      node.x += x - box.left;
      node.y += y - box.top;
    }
    x += width + spacing;
    rowHeight = Math.max(rowHeight, height);
  });
}

/** Number of non-incident edge pairs whose straight centre-to-centre lines cross. */
function edgeCrossings(edges: readonly LevelEdge[]): number {
  let crossings = 0;
  for (let i = 0; i < edges.length; i++) {
    const first = edges[i];
    if (!first) continue;
    for (let j = i + 1; j < edges.length; j++) {
      const second = edges[j];
      if (!second) continue;
      if (
        first.from === second.from ||
        first.from === second.to ||
        first.to === second.from ||
        first.to === second.to
      ) {
        continue;
      }
      if (segmentsCross(first.from, first.to, second.from, second.to)) crossings += 1;
    }
  }
  return crossings;
}

function edgeLengthSum(edges: readonly LevelEdge[]): number {
  let total = 0;
  for (const edge of edges) total += Math.hypot(edge.to.x - edge.from.x, edge.to.y - edge.from.y);
  return total;
}

/**
 * Swaps sibling pairs in the same rank when doing so removes 2D edge crossings introduced by
 * folding ranks into bands, or (when `shorten` is true) shortens edges without adding crossings.
 */
function uncrossRanks(members: readonly LevelNode[], entry: LevelNode, shorten: boolean): boolean {
  if (members.length > 60) return false;
  const edges = members.flatMap((node) => node.out);
  if (edges.length < 2) return false;
  const byRank = new Map<number, LevelNode[]>();
  for (const node of members) {
    if (node === entry) continue;
    const list = byRank.get(node.rank);
    if (list) list.push(node);
    else byRank.set(node.rank, [node]);
  }
  const groups = [...byRank.values()].filter((list) => list.length > 1);
  if (groups.length === 0) return false;

  let currentCrossings = edgeCrossings(edges);
  let currentLength = edgeLengthSum(edges);
  let changed = false;
  for (let pass = 0; pass < 6; pass++) {
    let improved = false;
    for (const list of groups) {
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (!a) continue;
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          if (!b) continue;
          const ax = a.x;
          const ay = a.y;
          const aBand = a.band;
          const aFlowX = a.flowX;
          const aFlowY = a.flowY;
          a.x = b.x;
          a.y = b.y;
          a.band = b.band;
          a.flowX = b.flowX;
          a.flowY = b.flowY;
          b.x = ax;
          b.y = ay;
          b.band = aBand;
          b.flowX = aFlowX;
          b.flowY = aFlowY;
          const nextCrossings = edgeCrossings(edges);
          const nextLength = edgeLengthSum(edges);
          const better =
            nextCrossings < currentCrossings ||
            (shorten && nextCrossings === currentCrossings && nextLength < currentLength - 1);
          if (better) {
            currentCrossings = nextCrossings;
            currentLength = nextLength;
            improved = true;
            changed = true;
          } else {
            b.x = a.x;
            b.y = a.y;
            b.band = a.band;
            b.flowX = a.flowX;
            b.flowY = a.flowY;
            a.x = ax;
            a.y = ay;
            a.band = aBand;
            a.flowX = aFlowX;
            a.flowY = aFlowY;
          }
        }
      }
    }
    if (!improved) break;
  }
  return changed;
}

function entryDrop(
  members: readonly LevelNode[],
  entry: LevelNode,
  pullTop: boolean,
  pullLeft: boolean,
): number {
  let drop = 0;
  if (pullTop) {
    let highestOther = Number.POSITIVE_INFINITY;
    for (const node of members) {
      if (node === entry) continue;
      highestOther = Math.min(highestOther, node.y - node.height / 2);
    }
    if (Number.isFinite(highestOther)) {
      drop = Math.max(drop, entry.y - entry.height / 2 - highestOther);
    }
  } else if (pullLeft) {
    let leftmostOther = Number.POSITIVE_INFINITY;
    for (const node of members) {
      if (node === entry) continue;
      leftmostOther = Math.min(leftmostOther, node.x - node.width / 2);
    }
    if (Number.isFinite(leftmostOther)) {
      drop = Math.max(drop, entry.x - entry.width / 2 - leftmostOther);
    }
  }
  return drop;
}

/**
 * Untangles remaining 2D edge crossings by reflecting a crossing endpoint onto its neighbour's
 * side of the other edge, or swapping crossing endpoints, keeping a move only when crossings
 * stay strictly lower after re-relaxing and settling without sinking the entry box.
 */
function untangleCrossings(
  members: readonly LevelNode[],
  entry: LevelNode,
  bands: number,
  settings: Settings,
): void {
  if (members.length > 40) return;
  const edges = members.flatMap((node) => node.out);
  if (edges.length < 2 || edges.length > 75) return;

  interface Snap {
    x: number;
    y: number;
    band: number;
    flowX: number;
    flowY: number;
  }
  const capture = (): Snap[] =>
    members.map((node) => ({
      x: node.x,
      y: node.y,
      band: node.band,
      flowX: node.flowX,
      flowY: node.flowY,
    }));
  const restore = (snap: readonly Snap[]) => {
    members.forEach((node, at) => {
      const saved = snap[at];
      if (!saved) return;
      node.x = saved.x;
      node.y = saved.y;
      node.band = saved.band;
      node.flowX = saved.flowX;
      node.flowY = saved.flowY;
    });
  };

  const pullTop = bands > 1 || !settings.horizontal;
  const pullLeft = bands > 1 || settings.horizontal;
  const maxRounds = members.length > 24 ? 3 : 4;
  const maxTrials = members.length > 24 ? 3 : 4;
  const maxPairs = 12;

  for (let round = 0; round < maxRounds; round++) {
    const beforeCrossings = edgeCrossings(edges);
    if (beforeCrossings === 0) break;
    const beforeDrop = entryDrop(members, entry, pullTop, pullLeft);
    const maxDrop = beforeDrop + Math.max(24, entry.height * 0.5);
    const baseline = capture();

    interface Candidate {
      apply: () => void;
      instantCrossings: number;
      instantLength: number;
    }
    const candidates: Candidate[] = [];
    const seen = new Set<string>();

    const evaluate = (key: string, apply: () => void) => {
      if (seen.has(key)) return;
      seen.add(key);
      apply();
      const instantCrossings = edgeCrossings(edges);
      const instantLength = edgeLengthSum(edges);
      restore(baseline);
      if (instantCrossings < beforeCrossings) {
        candidates.push({ apply, instantCrossings, instantLength });
      }
    };

    const tryFlip = (moving: LevelNode, anchor: LevelNode, lineA: LevelNode, lineB: LevelNode) => {
      if (moving === entry) return;
      const dx = lineB.x - lineA.x;
      const dy = lineB.y - lineA.y;
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-6) return;
      const along = ((moving.x - lineA.x) * dx + (moving.y - lineA.y) * dy) / lenSq;
      const foot = { x: lineA.x + along * dx, y: lineA.y + along * dy };
      const perp = unit(-dy, dx);
      const anchorSide = (anchor.x - lineA.x) * perp.x + (anchor.y - lineA.y) * perp.y;
      const sign = anchorSide >= 0 ? 1 : -1;
      const side = { x: perp.x * sign, y: perp.y * sign };
      const currentDist = Math.abs((moving.x - foot.x) * perp.x + (moving.y - foot.y) * perp.y);
      const offset = Math.max(
        support(moving, side.x, side.y) + settings.gap + 12,
        Math.min(90, currentDist),
      );
      const targetX = foot.x + side.x * offset;
      const targetY = foot.y + side.y * offset;
      evaluate(`flip:${moving.index}:${lineA.index}:${lineB.index}`, () => {
        moving.x = targetX;
        moving.y = targetY;
      });
    };

    const trySwap = (a: LevelNode, b: LevelNode) => {
      if (a === entry || b === entry || a === b) return;
      const key = a.index < b.index ? `swap:${a.index}:${b.index}` : `swap:${b.index}:${a.index}`;
      const ax = a.x;
      const ay = a.y;
      const aBand = a.band;
      const aFlowX = a.flowX;
      const aFlowY = a.flowY;
      const bx = b.x;
      const by = b.y;
      const bBand = b.band;
      const bFlowX = b.flowX;
      const bFlowY = b.flowY;
      evaluate(key, () => {
        a.x = bx;
        a.y = by;
        a.band = bBand;
        a.flowX = bFlowX;
        a.flowY = bFlowY;
        b.x = ax;
        b.y = ay;
        b.band = aBand;
        b.flowX = aFlowX;
        b.flowY = aFlowY;
      });
    };

    let pairsFound = 0;
    for (let i = 0; i < edges.length && pairsFound < maxPairs; i++) {
      const first = edges[i];
      if (!first) continue;
      for (let j = i + 1; j < edges.length && pairsFound < maxPairs; j++) {
        const second = edges[j];
        if (!second) continue;
        if (
          first.from === second.from ||
          first.from === second.to ||
          first.to === second.from ||
          first.to === second.to
        ) {
          continue;
        }
        if (!segmentsCross(first.from, first.to, second.from, second.to)) continue;
        pairsFound += 1;
        tryFlip(second.from, second.to, first.from, first.to);
        tryFlip(second.to, second.from, first.from, first.to);
        tryFlip(first.from, first.to, second.from, second.to);
        tryFlip(first.to, first.from, second.from, second.to);
        trySwap(first.from, second.from);
        trySwap(first.to, second.to);
        trySwap(first.from, second.to);
        trySwap(first.to, second.from);
      }
    }

    if (candidates.length === 0) break;
    candidates.sort(
      (a, b) => a.instantCrossings - b.instantCrossings || a.instantLength - b.instantLength,
    );

    let bestSnap: Snap[] | null = null;
    let bestCrossings = beforeCrossings;
    let bestLength = Number.POSITIVE_INFINITY;
    for (const candidate of candidates.slice(0, maxTrials)) {
      restore(baseline);
      candidate.apply();
      relax(members, entry, bands, settings, UNTANGLE_TRIAL_SWEEPS, UNTANGLE_TRIAL_LANE_PASSES);
      settle(members, settings.gap);
      if (entryDrop(members, entry, pullTop, pullLeft) > maxDrop) continue;
      const afterCrossings = edgeCrossings(edges);
      const afterLength = edgeLengthSum(edges);
      if (
        afterCrossings < bestCrossings ||
        (afterCrossings === bestCrossings && bestSnap !== null && afterLength < bestLength)
      ) {
        bestCrossings = afterCrossings;
        bestLength = afterLength;
        bestSnap = capture();
      }
    }
    if (!bestSnap) {
      restore(baseline);
      break;
    }
    restore(bestSnap);
    relax(members, entry, bands, settings, SWEEPS - UNTANGLE_TRIAL_SWEEPS, LANE_PASSES);
    settle(members, settings.gap);
    if (
      edgeCrossings(edges) >= beforeCrossings ||
      entryDrop(members, entry, pullTop, pullLeft) > maxDrop
    ) {
      restore(baseline);
      break;
    }
  }
}

function layoutLevel(
  sizes: readonly Shaped[],
  links: readonly LevelLink[],
  settings: Settings,
): Point[] {
  const nodes: LevelNode[] = sizes.map((size, index) => {
    const halfW = size.width * 0.5;
    const halfH = size.height * 0.5;
    const inset = hexagonInset(size);
    return {
      index,
      width: size.width,
      height: size.height,
      halfW,
      halfH,
      invHalfW: 1 / halfW,
      invHalfH: 1 / halfH,
      hexFlatHalf: halfW - inset,
      hexSlope: halfH > 1e-9 ? inset / halfH : 0,
      shape: size.shape,
      x: 0,
      y: 0,
      out: [],
      in: [],
      neighbours: [],
      rank: 0,
      band: 0,
      flowX: settings.horizontal ? 1 : 0,
      flowY: settings.horizontal ? 0 : 1,
      pairs: [],
    };
  });
  for (const link of links) {
    const from = nodes[link.from];
    const to = nodes[link.to];
    if (!from || !to || from === to) continue;
    const edge: LevelEdge = {
      from,
      to,
      labelWidth: link.labelWidth,
      labelHeight: link.labelHeight,
      back: false,
    };
    from.out.push(edge);
    to.in.push(edge);
  }
  for (const node of nodes) node.neighbours = neighboursOf(node);
  const visited = markBackEdges(nodes);
  const primary = visited[0];
  assignRanks(nodes, primary);
  const components = splitComponents(visited);
  for (const members of components) {
    const entry = primary && members.includes(primary) ? primary : members[0];
    if (!entry || members.length === 1) continue;
    const bands = seedPositions(members, settings);
    uncrossRanks(members, entry, true);
    buildPairs(members, settings);
    relax(members, entry, bands, settings);
    if (uncrossRanks(members, entry, false)) relax(members, entry, bands, settings);
    settle(members, settings.gap);
    untangleCrossings(members, entry, bands, settings);
  }
  packComponents(components, settings);
  return nodes.map((node) => ({ x: node.x, y: node.y }));
}

// ---------------------------------------------------------------------------------------------
// Groups, laid out from the innermost out.

interface TreeNode {
  id: string;
  width: number;
  height: number;
  shape: Outline;
  group: boolean;
  titleWidth: number;
  titleHeight: number;
  parent: TreeNode | null;
  children: TreeNode[];
  x: number;
  y: number;
}

function buildTree(inputs: readonly OrganicNodeInput[]): Map<string, TreeNode> {
  const tree = new Map<string, TreeNode>();
  for (const input of inputs) {
    if (tree.has(input.id)) continue;
    tree.set(input.id, {
      id: input.id,
      width: finitePositive(input.width, 1),
      height: finitePositive(input.height, 1),
      shape: input.isGroup === true ? "box" : (input.shape ?? "box"),
      group: input.isGroup === true,
      titleWidth: finiteOrZero(input.titleWidth),
      titleHeight: finiteOrZero(input.titleHeight),
      parent: null,
      children: [],
      x: 0,
      y: 0,
    });
  }
  for (const input of inputs) {
    const node = tree.get(input.id);
    const parent = input.parentId === undefined ? undefined : tree.get(input.parentId);
    if (!node || node.parent || !parent?.group) continue;
    let ancestor: TreeNode | null = parent;
    while (ancestor && ancestor !== node) ancestor = ancestor.parent;
    if (ancestor === node) continue;
    node.parent = parent;
    parent.children.push(node);
  }
  return tree;
}

/** The member of `owner` that holds `node`, or null when `node` lies outside `owner`. */
function representative(node: TreeNode | undefined, owner: TreeNode | null): TreeNode | null {
  let current: TreeNode | null = node ?? null;
  while (current && current.parent !== owner) current = current.parent;
  return current;
}

function arrange(
  owner: TreeNode | null,
  members: readonly TreeNode[],
  tree: ReadonlyMap<string, TreeNode>,
  edges: readonly OrganicEdgeInput[],
  settings: Settings,
): void {
  for (const member of members) {
    if (member.group) arrange(member, member.children, tree, edges, settings);
  }
  const index = new Map(members.map((member, at) => [member, at]));
  const links: LevelLink[] = [];
  for (const edge of edges) {
    const from = representative(tree.get(edge.source), owner);
    const to = representative(tree.get(edge.target), owner);
    const fromIndex = from ? index.get(from) : undefined;
    const toIndex = to ? index.get(to) : undefined;
    if (fromIndex === undefined || toIndex === undefined || fromIndex === toIndex) continue;
    links.push({
      from: fromIndex,
      to: toIndex,
      labelWidth: finiteOrZero(edge.labelWidth),
      labelHeight: finiteOrZero(edge.labelHeight),
    });
  }
  const positions = layoutLevel(members, links, settings);
  members.forEach((member, at) => {
    member.x = positions[at]?.x ?? 0;
    member.y = positions[at]?.y ?? 0;
  });
  if (!owner) return;
  const top = owner.titleHeight > 0 ? owner.titleHeight + TITLE_GAP : GROUP_PAD;
  const minWidth = owner.titleWidth + GROUP_PAD * 2;
  if (members.length === 0) {
    owner.width = Math.max(minWidth, GROUP_PAD * 2 + 40);
    owner.height = top + GROUP_PAD + 24;
    return;
  }
  const box = boundsOf(members);
  owner.width = Math.max(box.right - box.left + GROUP_PAD * 2, minWidth);
  owner.height = top + (box.bottom - box.top) + GROUP_PAD;
  const centreX = (box.left + box.right) / 2;
  for (const member of members) {
    member.x -= centreX;
    member.y = member.y - box.top + top - owner.height / 2;
  }
}

function toAbsolute(node: TreeNode, originX: number, originY: number): void {
  node.x += originX;
  node.y += originY;
  for (const child of node.children) toAbsolute(child, node.x, node.y);
}

// ---------------------------------------------------------------------------------------------
// Edge routes and label places, once every box sits where it ends up.

function borderPoint(box: PlacedBox, direction: Point): Point {
  const extent = reach(box, direction.x, direction.y);
  return { x: box.x + direction.x * extent, y: box.y + direction.y * extent };
}

function bezier(start: Point, control: Point, end: Point, at: number): Point {
  const rest = 1 - at;
  return {
    x: rest * rest * start.x + 2 * rest * at * control.x + at * at * end.x,
    y: rest * rest * start.y + 2 * rest * at * control.y + at * at * end.y,
  };
}

function cubic(start: Point, first: Point, second: Point, end: Point, at: number): Point {
  const rest = 1 - at;
  const a = rest * rest * rest;
  const b = 3 * rest * rest * at;
  const c = 3 * rest * at * at;
  const d = at * at * at;
  return {
    x: a * start.x + b * first.x + c * second.x + d * end.x,
    y: a * start.y + b * first.y + c * second.y + d * end.y,
  };
}

/** Distance travelled along a polyline at each of its points. */
function runningLengths(points: readonly Point[]): number[] {
  const lengths = [0];
  for (let at = 1; at < points.length; at++) {
    const from = points[at - 1];
    const to = points[at];
    const before = lengths[at - 1] ?? 0;
    lengths.push(from && to ? before + Math.hypot(to.x - from.x, to.y - from.y) : before);
  }
  return lengths;
}

/** The point `distance` along a polyline, given its running lengths. */
function pointAlong(points: readonly Point[], lengths: readonly number[], distance: number): Point {
  const first = points[0] ?? { x: 0, y: 0 };
  if (distance <= 0) return { ...first };
  let low = 0;
  let high = lengths.length - 1;
  if (distance >= (lengths[high] ?? 0)) return { ...(points[high] ?? first) };
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if ((lengths[middle] ?? 0) < distance) low = middle;
    else high = middle;
  }
  const from = points[low] ?? first;
  const to = points[high] ?? from;
  const span = (lengths[high] ?? 0) - (lengths[low] ?? 0);
  const t = span > 1e-9 ? (distance - (lengths[low] ?? 0)) / span : 0;
  return { x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t };
}

/** A curve from border to border, with `at` giving the point at a value of its parameter. */
interface Curve {
  start: Point;
  end: Point;
  samples: Point[];
  at: (share: number) => Point;
}

function sampled(start: Point, end: Point, at: (share: number) => Point): Curve {
  const samples = Array.from({ length: CURVE_SAMPLES + 1 }, (_, step) => at(step / CURVE_SAMPLES));
  return { start, end, samples, at };
}

/** A quadratic curve from border to border whose middle passes `offset` beside `middle`. */
function bend(
  source: PlacedBox,
  target: PlacedBox,
  middle: Point,
  normal: Point,
  offset: number,
): Curve {
  const apex = { x: middle.x + normal.x * offset, y: middle.y + normal.y * offset };
  const pull = { x: middle.x + normal.x * offset * 2, y: middle.y + normal.y * offset * 2 };
  const start = borderPoint(source, unit(pull.x - source.x, pull.y - source.y));
  const end = borderPoint(target, unit(pull.x - target.x, pull.y - target.y));
  const control = {
    x: 2 * apex.x - (start.x + end.x) / 2,
    y: 2 * apex.y - (start.y + end.y) / 2,
  };
  return sampled(start, end, (share) => bezier(start, control, end, share));
}

const AXES: readonly Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

/** Ways out of `box` toward `other`: straight at it, and square through each side facing it. */
function portDirections(box: PlacedBox, other: PlacedBox): Point[] {
  const direct = unit(other.x - box.x, other.y - box.y);
  const facing = AXES.filter((axis) => {
    const along = axis.x * direct.x + axis.y * direct.y;
    return along > 0.1 && along < 0.995;
  });
  return [direct, ...facing];
}

/**
 * Curves that leave the source and reach the target square to sides that face each other, for
 * when a flat box sits so close beside its partner that every bend around the straight line clips
 * a corner, hides its label or wraps onto a far side. Each end runs along its own ray from the
 * box's centre, so Mermaid docks it where it starts.
 */
function portCurves(source: PlacedBox, target: PlacedBox): Curve[] {
  const curves: Curve[] = [];
  const outs = portDirections(source, target);
  const ins = portDirections(target, source);
  outs.forEach((out, outAt) => {
    const start = borderPoint(source, out);
    ins.forEach((back, backAt) => {
      // Straight from centre to centre is the bend with no offset.
      if (outAt === 0 && backAt === 0) return;
      const end = borderPoint(target, back);
      const gap = { x: end.x - start.x, y: end.y - start.y };
      const chord = Math.hypot(gap.x, gap.y);
      const turn = out.x * back.y - out.y * back.x;
      // Where the two rays meet ahead of both ends, one quarter turn through there reads cleanly.
      const lead = Math.abs(turn) > 0.2 ? (gap.x * back.y - gap.y * back.x) / turn : 0;
      const tail = Math.abs(turn) > 0.2 ? (gap.x * out.y - gap.y * out.x) / turn : 0;
      let first: number;
      let second: number;
      if (lead > 2 && tail > 2) {
        first = Math.min(chord, (lead * 2) / 3);
        second = Math.min(chord, (tail * 2) / 3);
      } else {
        const ahead = gap.x * out.x + gap.y * out.y;
        const behind = -(gap.x * back.x + gap.y * back.y);
        if (ahead <= 0 || behind <= 0) return;
        first = Math.max(8, ahead / 2);
        second = Math.max(8, behind / 2);
      }
      const leave = { x: start.x + out.x * first, y: start.y + out.y * first };
      const arrive = { x: end.x + back.x * second, y: end.y + back.y * second };
      curves.push(sampled(start, end, (share) => cubic(start, leave, arrive, end, share)));
    });
  });
  return curves;
}

interface RoutedPath {
  points: Point[];
  segs: [Point, Point][];
  bounds: Rect;
  to: string;
}

interface RouteContext {
  boxes: ReadonlyMap<string, PlacedBox>;
  leaves: readonly PlacedBox[];
  leafRects: readonly { box: PlacedBox; rect: Rect }[];
  groups: readonly PlacedBox[];
  groupRects: readonly Rect[];
  labels: Rect[];
  /** Routed lines, each with cached segments, bounds, and the box its arrowhead reaches. */
  paths: RoutedPath[];
  /** Offsets already chosen for each multi-edge bundle, so parallel lines stay visibly apart. */
  bundleOffsets: Map<string, number[]>;
  /** Where routed edges draw their arrowheads, and the box each one reaches. */
  arrows: { rect: Rect; to: string }[];
}

function pushPath(context: RouteContext, points: Point[], to: string): void {
  context.paths.push({
    points,
    segs: segments(points),
    bounds: polylineBounds(points),
    to,
  });
}

/** The compact box an arrowhead ending at `end` covers outside the border along `outward`. */
function arrowRect(end: Point, outward?: Point): Rect {
  const cx = outward ? end.x + outward.x * ARROW_HALF : end.x;
  const cy = outward ? end.y + outward.y * ARROW_HALF : end.y;
  return rectAround(cx, cy, ARROW_HALF * 2, ARROW_HALF * 2);
}

/**
 * The arrowheads an edge draws where Mermaid docks it, given the kept points nearest each end,
 * each with the box it reaches.
 */
function arrowsAt(
  source: PlacedBox,
  first: Point,
  target: PlacedBox,
  last: Point,
  edge: OrganicEdgeInput,
): { rect: Rect; to: string }[] {
  const arrows: { rect: Rect; to: string }[] = [];
  if (edge.endArrow !== false) {
    const dock = dockPoint(target, last);
    arrows.push({ rect: arrowRect(dock, unit(last.x - dock.x, last.y - dock.y)), to: target.id });
  }
  if (edge.startArrow === true) {
    const dock = dockPoint(source, first);
    arrows.push({ rect: arrowRect(dock, unit(first.x - dock.x, first.y - dock.y)), to: source.id });
  }
  return arrows;
}

function ancestorsOf(box: PlacedBox, boxes: ReadonlyMap<string, PlacedBox>): Set<string> {
  const found = new Set<string>();
  for (
    let parent = box.parentId === null ? undefined : boxes.get(box.parentId);
    parent && !found.has(parent.id);
    parent = parent.parentId === null ? undefined : boxes.get(parent.parentId)
  ) {
    found.add(parent.id);
  }
  return found;
}

function labelRect(point: Point, edge: OrganicEdgeInput): Rect {
  return rectAround(
    point.x,
    point.y,
    finiteOrZero(edge.labelWidth) + 4,
    finiteOrZero(edge.labelHeight) + 2,
  );
}

function hasLabel(edge: OrganicEdgeInput): boolean {
  return finiteOrZero(edge.labelWidth) > 0 && finiteOrZero(edge.labelHeight) > 0;
}

function labelCost(rect: Rect, context: RouteContext, skipLeaf?: PlacedBox): number {
  let cost = 0;
  for (const entry of context.leafRects) {
    if (entry.box === skipLeaf) continue;
    const area = overlapArea(rect, entry.rect);
    if (area > 0) cost += 800 + area * 0.5;
  }
  for (const other of context.labels) {
    const area = overlapArea(rect, other);
    if (area > 0) cost += 700 + area * 0.5;
  }
  for (const arrow of context.arrows) {
    if (overlapArea(rect, arrow.rect) > 0) cost += 600;
  }
  const area = (rect.right - rect.left) * (rect.bottom - rect.top);
  for (const groupRect of context.groupRects) {
    const inside = overlapArea(rect, groupRect);
    // A label across a group's frame hides a piece of it.
    if (inside > 0 && inside < area) cost += 40;
  }
  for (const path of context.paths) {
    if (!touches(rect, path.bounds)) continue;
    for (const [p, q] of path.segs) {
      if (segmentHitsRect(p, q, rect)) {
        cost += 70;
        break;
      }
    }
  }
  return cost;
}

function routeLoop(edge: OrganicEdgeInput, box: PlacedBox, context: RouteContext): RoutedEdge {
  const labelWidth = finiteOrZero(edge.labelWidth);
  const labelHeight = finiteOrZero(edge.labelHeight);
  const sides = [
    { x: 1, y: 0 },
    { x: 0, y: -1 },
    { x: -1, y: 0 },
    { x: 0, y: 1 },
  ];
  let best = null as { cost: number; route: RoutedEdge; rect: Rect | null; path: Point[] } | null;
  for (const side of sides) {
    const half = side.x !== 0 ? box.height / 2 : box.width / 2;
    const depth = side.x !== 0 ? box.width / 2 : box.height / 2;
    const spread = Math.min(10, half * 0.6);
    const reach = 22;
    const at = (out: number, along: number): Point => ({
      x: box.x + side.x * (depth + out) - side.y * along,
      y: box.y + side.y * (depth + out) + side.x * along,
    });
    const loop = [
      at(END_CLEARANCE, -spread),
      at(reach, -spread - 6),
      at(reach, spread + 6),
      at(END_CLEARANCE, spread),
    ];
    const extent = labelWidth * Math.abs(side.x) + labelHeight * Math.abs(side.y);
    const label = hasLabel(edge) ? at(reach + 6 + extent / 2, 0) : at(reach, 0);
    const rect = hasLabel(edge) ? labelRect(label, edge) : null;
    const reachRect = polylineBounds(loop);
    let cost = rect ? labelCost(rect, context, box) : 0;
    for (const entry of context.leafRects) {
      if (entry.box === box) continue;
      if (overlapArea(reachRect, entry.rect) > 0) cost += 900;
    }
    for (const arrow of context.arrows) {
      if (overlapArea(reachRect, arrow.rect) > 0) cost += 500;
    }
    for (const path of context.paths) {
      if (!touches(reachRect, path.bounds)) continue;
      for (const [p, q] of path.segs) {
        if (segmentHitsRect(p, q, reachRect)) {
          cost += 200;
          break;
        }
      }
    }
    if (!best || cost < best.cost) {
      const centre = { x: box.x, y: box.y };
      best = {
        cost,
        route: { id: edge.id, points: [centre, ...loop, centre], label },
        rect,
        path: loop,
      };
    }
  }
  if (!best) throw new Error("A loop has four sides to try");
  if (best.rect) context.labels.push(best.rect);
  pushPath(context, best.path, box.id);
  const last = best.path.at(-1);
  if (last) context.arrows.push({ rect: arrowRect(last), to: box.id });
  return best.route;
}

/**
 * The inner points of a curve that Mermaid keeps: those clear of both boxes, or the middle one when
 * none is. Mermaid ends each line where the ray from a box's centre to the nearest inner point
 * leaves the box, so a point grazing the box would bend the line's end back along its side.
 */
function keptPoints(curve: Curve, source: PlacedBox, target: PlacedBox): Point[] {
  const inner = curve.samples.slice(1, -1);
  const clear = inner.filter(
    (point) =>
      clearance(source, point) >= END_CLEARANCE && clearance(target, point) >= END_CLEARANCE,
  );
  return clear.length > 0 ? clear : [inner[Math.floor(inner.length / 2)] ?? curve.at(0.5)];
}

/** Where Mermaid docks a line on `box`, given the kept inner point nearest that end. */
function dockPoint(box: PlacedBox, nearest: Point): Point {
  return borderPoint(box, unit(nearest.x - box.x, nearest.y - box.y));
}

/**
 * A best bend that costs this much clips a box, hides a label or an arrowhead, wraps onto a far
 * side or crosses several lines, so curves anchored on facing sides are tried too.
 */
const PORT_TRIGGER = 100;

function routeEdge(
  edge: OrganicEdgeInput,
  source: PlacedBox,
  target: PlacedBox,
  bundleKey: string,
  bundle: readonly OrganicEdgeInput[],
  context: RouteContext,
): RoutedEdge {
  const [first, second] = edge.source < edge.target ? [source, target] : [target, source];
  const axis = unit(second.x - first.x, second.y - first.y);
  const normal = { x: -axis.y, y: axis.x };
  const across = (item: OrganicEdgeInput) =>
    hasLabel(item)
      ? finiteOrZero(item.labelWidth) * Math.abs(normal.x) +
        finiteOrZero(item.labelHeight) * Math.abs(normal.y)
      : 0;
  const spread = Math.max(24, sum(bundle.map(across)) / Math.max(1, bundle.length) + 10);
  const base = (bundle.indexOf(edge) - (bundle.length - 1) / 2) * spread;
  const siblingOffsets = context.bundleOffsets.get(bundleKey) ?? [];

  const skip = new Set([source.id, target.id]);
  for (const id of ancestorsOf(source, context.boxes)) skip.add(id);
  for (const id of ancestorsOf(target, context.boxes)) skip.add(id);
  const within = (box: PlacedBox) => {
    const above = ancestorsOf(box, context.boxes);
    return above.has(source.id) || above.has(target.id);
  };
  const obstacles = context.leaves
    .filter((leaf) => !skip.has(leaf.id) && !within(leaf))
    .map((leaf) => boundedOutlineOf(leaf, 4));
  const clusters = context.groups
    .filter((group) => !skip.has(group.id) && !within(group))
    .map((group) => rectAround(group.x, group.y, group.width, group.height));
  const sourceOutline = boundedOutlineOf(source, -1);
  const targetOutline = boundedOutlineOf(target, -1);

  const direction = unit(target.x - source.x, target.y - source.y);
  const exit = borderPoint(source, direction);
  const entry = borderPoint(target, { x: -direction.x, y: -direction.y });
  const middle = { x: (exit.x + entry.x) / 2, y: (exit.y + entry.y) / 2 };

  const steps = [0, 12, 26, 44, 66, 94, 130, 180];
  // A bundled edge prefers its own side, but may bow less, or cross over, when boxes crowd it.
  const offsets =
    base === 0
      ? steps.flatMap((step) => (step === 0 ? [0] : [step, -step]))
      : [
          ...steps.map((step) => base + Math.sign(base) * step),
          ...steps.slice(1).map((step) => base - Math.sign(base) * step),
        ];
  const startArrow = edge.startArrow === true;
  const endArrow = edge.endArrow !== false;

  let best = null as {
    cost: number;
    offset: number;
    curve: Curve;
    label: Point;
    rect: Rect | null;
  } | null;
  // Every cost is positive, so a curve stops being scored once it can no longer win.
  const consider = (curve: Curve, offset: number, deviation: number) => {
    let cost = deviation;
    if (best && cost >= best.cost) return;
    if (siblingOffsets.some((other) => Math.abs(offset - other) < 20)) cost += 120;
    if (best && cost >= best.cost) return;
    const curveBounds = polylineBounds(curve.samples);
    const lines = segments(curve.samples);
    for (const outline of obstacles) {
      if (!touches(curveBounds, outline.bounds)) continue;
      for (const [p, q] of lines) {
        if (segmentHitsPolygon(p, q, outline)) {
          cost += 1000;
          break;
        }
      }
      if (best && cost >= best.cost) return;
    }
    for (let at = 1; at < curve.samples.length - 1; at += 1) {
      const point = curve.samples[at];
      if (point && (insidePolygon(sourceOutline, point) || insidePolygon(targetOutline, point))) {
        cost += 400;
        if (best && cost >= best.cost) return;
      }
    }
    for (let at = 1; at < lines.length - 1; at += 1) {
      const pair = lines[at];
      if (
        pair &&
        (segmentHitsPolygon(pair[0], pair[1], sourceOutline) ||
          segmentHitsPolygon(pair[0], pair[1], targetOutline))
      ) {
        cost += 400;
        if (best && cost >= best.cost) return;
      }
    }
    // Discourage wide bends that wrap around onto a box's far side (facing away from its partner),
    // judged where Mermaid will dock each end rather than where the curve starts.
    const kept = keptPoints(curve, source, target);
    const first = kept[0] ?? curve.start;
    const last = kept.at(-1) ?? curve.end;
    const startDock = dockPoint(source, first);
    const startFace = faceNormal(source, startDock);
    if (startFace.x * direction.x + startFace.y * direction.y < -0.15) cost += 300;
    const endDock = dockPoint(target, last);
    const endFace = faceNormal(target, endDock);
    if (endFace.x * -direction.x + endFace.y * -direction.y < -0.15) cost += 300;
    if (best && cost >= best.cost) return;
    for (const rect of clusters) {
      if (!touches(curveBounds, rect)) continue;
      for (const point of curve.samples) {
        if (inside(rect, point)) {
          cost += 60;
          break;
        }
      }
    }
    if (best && cost >= best.cost) return;
    for (const path of context.paths) {
      if (!touches(curveBounds, path.bounds)) continue;
      for (const [a, b] of path.segs) {
        for (const [p, q] of lines) if (segmentsCross(p, q, a, b)) cost += 50;
      }
      if (best && cost >= best.cost) return;
    }
    for (const rect of context.labels) {
      if (!touches(curveBounds, rect)) continue;
      for (const [p, q] of lines) {
        if (segmentHitsRect(p, q, rect)) {
          cost += 40;
          break;
        }
      }
    }
    if (best && cost >= best.cost) return;
    // A line through another edge's arrowhead hides it. Arrowheads that reach the same box are
    // spread apart along its side once drawn, so only the rest count.
    const ownArrows = arrowsAt(source, first, target, last, edge);
    for (const arrow of context.arrows) {
      if (arrow.to === target.id || !touches(curveBounds, arrow.rect)) continue;
      for (const [p, q] of lines) {
        if (segmentHitsRect(p, q, arrow.rect)) {
          cost += 500;
          break;
        }
      }
      if (best && cost >= best.cost) return;
    }
    for (const path of context.paths) {
      for (const arrow of ownArrows) {
        if (path.to === arrow.to || !touches(arrow.rect, path.bounds)) continue;
        for (const [p, q] of path.segs) {
          if (segmentHitsRect(p, q, arrow.rect)) {
            cost += 500;
            break;
          }
        }
      }
      if (best && cost >= best.cost) return;
    }
    if (!hasLabel(edge)) {
      best = { cost, offset, curve, label: curve.at(0.5), rect: null };
      return;
    }
    // The label is judged on the line Mermaid will draw: docked on each box, with each arrowhead's
    // end pulled back, so a bend that leaves its label no clear spot there loses.
    const line = drawnCurve(
      dockEdgePoints(
        [{ x: source.x, y: source.y }, ...kept, { x: target.x, y: target.y }],
        source,
        target,
        startDock,
        endDock,
        startArrow,
        endArrow,
      ),
      startArrow,
      endArrow,
    );
    const lengths = runningLengths(line);
    const length = lengths.at(-1) ?? 0;
    const chevrons = chevronsOf(line, lengths, startArrow, endArrow);
    for (const share of ROUTE_SHARES) {
      const drift = Math.abs(share - 0.5) * length * DRIFT_COST;
      if (best && cost + drift >= best.cost) break;
      const label = pointAlong(line, lengths, length * share);
      const rect = labelRect(label, edge);
      const ownArrow = chevrons.some((chevron) => overlapArea(rect, chevron) > 0) ? 600 : 0;
      const total = cost + drift + ownArrow + labelCost(rect, context);
      if (!best || total < best.cost) best = { cost: total, offset, curve, label, rect };
    }
  };
  for (const offset of offsets) {
    const deviation = 0.35 * Math.abs(offset - base);
    if (best && deviation >= best.cost) continue;
    consider(bend(source, target, middle, normal, offset), offset, deviation);
    if (best && best.cost < 1) break;
  }
  if (best && best.cost >= PORT_TRIGGER) {
    for (const curve of portCurves(source, target)) {
      const apex = curve.at(0.5);
      const offset = (apex.x - middle.x) * normal.x + (apex.y - middle.y) * normal.y;
      const along = (apex.x - middle.x) * axis.x + (apex.y - middle.y) * axis.y;
      consider(curve, offset, 0.35 * Math.hypot(offset - base, along));
    }
  }
  if (!best) throw new Error("There is always a straight route to try");
  if (best.rect) context.labels.push(best.rect);
  pushPath(context, best.curve.samples, target.id);
  if (bundle.length > 1) {
    context.bundleOffsets.set(bundleKey, [...siblingOffsets, best.offset]);
  }
  const kept = keptPoints(best.curve, source, target);
  context.arrows.push(
    ...arrowsAt(source, kept[0] ?? best.curve.start, target, kept.at(-1) ?? best.curve.end, edge),
  );
  return {
    id: edge.id,
    points: [{ x: source.x, y: source.y }, ...kept, { x: target.x, y: target.y }],
    label: best.label,
  };
}

/** How far a point stands outside a box's outline, along the ray from the box's centre. */
function clearance(box: PlacedBox, point: Point): number {
  const direction = unit(point.x - box.x, point.y - box.y);
  return Math.hypot(point.x - box.x, point.y - box.y) - reach(box, direction.x, direction.y);
}

/**
 * Routes each edge as a curve that bends around boxes in its way, with parallel and reciprocal
 * edges bowed to opposite sides, and places each label where it covers no box and no other label.
 * Edges come back in input order; an edge naming a missing box is left out.
 */
export function routeOrganicEdges(
  boxes: readonly PlacedBox[],
  edges: readonly OrganicEdgeInput[],
): RoutedEdge[] {
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const leaves = boxes.filter((box) => !box.isGroup);
  const groups = boxes.filter((box) => box.isGroup);
  const context: RouteContext = {
    boxes: byId,
    leaves,
    leafRects: leaves.map((leaf) => ({
      box: leaf,
      rect: rectAround(leaf.x, leaf.y, leaf.width, leaf.height, 2),
    })),
    groups,
    groupRects: groups.map((group) => rectAround(group.x, group.y, group.width, group.height)),
    // A group's title counts as a label already placed, so lines and labels keep off it.
    labels: boxes.flatMap(({ x, y, height, title }) =>
      title ? [rectAround(x, y - height / 2 + title.height / 2, title.width, title.height)] : [],
    ),
    paths: [],
    bundleOffsets: new Map(),
    arrows: [],
  };
  const valid = edges.filter((edge) => byId.has(edge.source) && byId.has(edge.target));
  const bundles = new Map<string, OrganicEdgeInput[]>();
  const bundleKey = (edge: OrganicEdgeInput) =>
    edge.source < edge.target
      ? `${edge.source}\u0000${edge.target}`
      : `${edge.target}\u0000${edge.source}`;
  for (const edge of valid) {
    const key = bundleKey(edge);
    bundles.set(key, [...(bundles.get(key) ?? []), edge]);
  }
  const routes = new Map<OrganicEdgeInput, RoutedEdge>();
  // Route single edges before multi-edge bundles so wide parallel bows bend around direct edges.
  const single = (edge: OrganicEdgeInput) => (bundles.get(bundleKey(edge))?.length ?? 1) === 1;
  const order = [
    ...valid.filter((edge) => hasLabel(edge) && single(edge)),
    ...valid.filter((edge) => hasLabel(edge) && !single(edge)),
    ...valid.filter((edge) => !hasLabel(edge) && single(edge)),
    ...valid.filter((edge) => !hasLabel(edge) && !single(edge)),
  ];
  for (const edge of order) {
    const source = byId.get(edge.source);
    const target = byId.get(edge.target);
    if (!source || !target) continue;
    routes.set(
      edge,
      source === target
        ? routeLoop(edge, source, context)
        : routeEdge(
            edge,
            source,
            target,
            bundleKey(edge),
            bundles.get(bundleKey(edge)) ?? [edge],
            context,
          ),
    );
  }
  return valid.flatMap((edge) => {
    const route = routes.get(edge);
    return route ? [route] : [];
  });
}

// ---------------------------------------------------------------------------------------------
// Labels on the lines as drawn, once each edge's path is final.

/** An edge's path as drawn, flattened to a polyline from its start to its end. */
export interface DrawnLine {
  id: string;
  points: readonly Point[];
  startArrow: boolean;
  endArrow: boolean;
  labelWidth?: number | undefined;
  labelHeight?: number | undefined;
  /** Where a label stays put, such as a self loop's, set beside its loop rather than on it. */
  fixed?: Point | undefined;
}

/** Least gap between a label and a box or another label. */
const LABEL_CLEAR = 2;
/** Shares of a line's length a label may sit at, nearest the middle first. */
const LABEL_SHARES = [0.5, ...Array.from({ length: 14 }, (_, at) => (at + 1) * 0.025)].flatMap(
  (offset, at) => (at === 0 ? [offset] : [0.5 - offset, 0.5 + offset]),
);

function polylineBounds(points: readonly Point[]): Rect {
  let left = Number.POSITIVE_INFINITY;
  let top = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    if (point.x < left) left = point.x;
    if (point.x > right) right = point.x;
    if (point.y < top) top = point.y;
    if (point.y > bottom) bottom = point.y;
  }
  return { left, top, right, bottom };
}

function grown(rect: Rect, by: number): Rect {
  return {
    left: rect.left - by,
    top: rect.top - by,
    right: rect.right + by,
    bottom: rect.bottom + by,
  };
}

/** Whether two rectangles meet, counting a flat one, such as a level line's bounds. */
function touches(a: Rect, b: Rect): boolean {
  return a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
}

/**
 * Places each edge's label on its line as drawn: at the middle of the line's length when that
 * spot covers no box, other label or arrowhead, or else at the nearest spot along the line that
 * does, keeping `ARROW_CLEAR` from every arrowhead. Short lines choose first, having the least
 * room. Returns each label's centre by edge id.
 */
export function placeEdgeLabels(
  boxes: readonly PlacedBox[],
  lines: readonly DrawnLine[],
): Map<string, Point> {
  const leaves = boxes
    .filter((box) => !box.isGroup)
    .map((box) => rectAround(box.x, box.y, box.width, box.height, LABEL_CLEAR));
  const frames = boxes
    .filter((box) => box.isGroup)
    .map((box) => rectAround(box.x, box.y, box.width, box.height));
  const taken: Rect[] = boxes.flatMap(({ x, y, height, title }) =>
    title ? [rectAround(x, y - height / 2 + title.height / 2, title.width, title.height)] : [],
  );
  const drawn = lines
    .filter((line) => line.points.length >= 2)
    .map((line) => ({
      line,
      segs: segments(line.points),
      lengths: runningLengths(line.points),
      bounds: polylineBounds(line.points),
    }));
  const arrows = drawn.flatMap(({ line, lengths }) =>
    chevronsOf(line.points, lengths, line.startArrow, line.endArrow),
  );

  const placed = new Map<string, Point>();
  const size = (line: DrawnLine) => ({
    width: finiteOrZero(line.labelWidth),
    height: finiteOrZero(line.labelHeight),
  });
  for (const line of lines) {
    const { width, height } = size(line);
    if (width === 0 || height === 0 || !line.fixed) continue;
    placed.set(line.id, line.fixed);
    taken.push(rectAround(line.fixed.x, line.fixed.y, width, height));
  }

  const order = drawn
    .filter(({ line }) => !placed.has(line.id) && size(line).width > 0 && size(line).height > 0)
    .sort((a, b) => (a.lengths.at(-1) ?? 0) - (b.lengths.at(-1) ?? 0));
  for (const { line, lengths } of order) {
    const { width, height } = size(line);
    const total = lengths.at(-1) ?? 0;
    let best = null as { cost: number; point: Point; rect: Rect } | null;
    for (const share of LABEL_SHARES) {
      const drift = Math.abs(share - 0.5) * total * DRIFT_COST;
      if (best && drift >= best.cost) break;
      const point = pointAlong(line.points, lengths, total * share);
      const rect = rectAround(point.x, point.y, width, height);
      let cost = drift;
      for (const leaf of leaves) {
        const area = overlapArea(rect, leaf);
        if (area > 0) cost += 800 + area * 0.5;
      }
      const spaced = grown(rect, LABEL_CLEAR);
      for (const other of taken) {
        const area = overlapArea(spaced, other);
        if (area > 0) cost += 700 + area * 0.5;
      }
      for (const arrow of arrows) if (overlapArea(rect, arrow) > 0) cost += 600;
      const area = width * height;
      for (const frame of frames) {
        const inside = overlapArea(rect, frame);
        if (inside > 0 && inside < area) cost += 40;
      }
      for (const other of drawn) {
        if (other.line === line || !touches(rect, other.bounds)) continue;
        for (const [p, q] of other.segs) {
          if (segmentHitsRect(p, q, rect)) {
            cost += 70;
            break;
          }
        }
      }
      if (!best || cost < best.cost) best = { cost, point, rect };
    }
    if (!best) continue;
    placed.set(line.id, best.point);
    taken.push(best.rect);
  }
  return placed;
}

function resolveSettings(options: OrganicOptions | undefined): Settings {
  return {
    gap: finitePositive(options?.gap, DEFAULT_GAP),
    edgeGap: finitePositive(options?.edgeGap, DEFAULT_EDGE_GAP),
    aspect: finitePositive(options?.targetAspect, DEFAULT_ASPECT),
    horizontal: /^\s*(?:LR|RL)\b/i.test(options?.direction ?? ""),
  };
}

/**
 * Places every box so no two siblings overlap, each group around its children with room for its
 * title, and routes every edge between the final boxes. The result starts at (0, 0).
 */
export function layoutOrganic(input: OrganicInput): OrganicLayout {
  const settings = resolveSettings(input.options);
  const tree = buildTree(input.nodes);
  const roots = [...tree.values()].filter((node) => node.parent === null);
  arrange(null, roots, tree, input.edges, settings);
  for (const root of roots) toAbsolute(root, 0, 0);

  const nodes: PlacedBox[] = [...tree.values()].map((node) => ({
    id: node.id,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    shape: node.shape,
    isGroup: node.group,
    parentId: node.parent?.id ?? null,
    ...(node.group && node.titleWidth > 0 && node.titleHeight > 0
      ? { title: { width: node.titleWidth, height: node.titleHeight } }
      : {}),
  }));
  const edges = routeOrganicEdges(nodes, input.edges);

  const extent = boundsOf(nodes);
  for (const edge of edges) {
    const original = input.edges.find((item) => item.id === edge.id);
    const points = [...edge.points.slice(1, -1), edge.label];
    for (const point of points) {
      extent.left = Math.min(extent.left, point.x);
      extent.top = Math.min(extent.top, point.y);
      extent.right = Math.max(extent.right, point.x);
      extent.bottom = Math.max(extent.bottom, point.y);
    }
    if (original && hasLabel(original)) {
      const rect = labelRect(edge.label, original);
      extent.left = Math.min(extent.left, rect.left);
      extent.top = Math.min(extent.top, rect.top);
      extent.right = Math.max(extent.right, rect.right);
      extent.bottom = Math.max(extent.bottom, rect.bottom);
    }
  }
  const shift = (point: Point): Point => ({ x: point.x - extent.left, y: point.y - extent.top });
  return {
    nodes: nodes.map((node) => ({ ...node, ...shift(node) })),
    edges: edges.map((edge) => ({
      id: edge.id,
      points: edge.points.map(shift),
      label: shift(edge.label),
    })),
    width: extent.right - extent.left,
    height: extent.bottom - extent.top,
  };
}
