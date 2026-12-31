/**
 * Pure 2D geometry, shape outlines, docking, port spreading and drawn-curve helpers shared by
 * organic layout, routing, label placement and the Mermaid renderer.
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

export interface OrganicOptions {
  /** Least clearance between two boxes. */
  gap?: number | undefined;
  /** Least visible run of an edge between the boxes it joins, room for its arrowhead. */
  edgeGap?: number | undefined;
  /** Width over height the layout aims for. */
  targetAspect?: number | undefined;
  /** Mermaid's direction: `LR` and `RL` read across, anything else reads down. */
  direction?: string | undefined;
  /** Target width before width pressure kicks in. */
  maxWidth?: number | undefined;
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

export interface PortSpec {
  nodeId: string;
  box: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">;
  isCylinder?: boolean | undefined;
  hit: Point;
  /** Nearby curve point used to sort ports along a face in non-crossing order. */
  guide: Point;
}

export interface Settings {
  gap: number;
  edgeGap: number;
  aspect: number;
  horizontal: boolean;
  maxWidth: number;
  squeeze: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Shaped extends Size {
  shape: Outline;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface BoundedPolygon {
  points: Point[];
  bounds: Rect;
}

export const DEFAULT_GAP = 18;
export const DEFAULT_EDGE_GAP = 26;
export const DEFAULT_ASPECT = 1.15;
/** Width the default reader panel shows whole at the smallest label size, less Mermaid padding. */
export const DEFAULT_MAX_WIDTH = 390;
/** Clear run of line on each side of an edge label, so the arrow still reads. */
export const LABEL_MARGIN = 12;
/** Extra pull toward the middle for each part a drawing is wider than `maxWidth`. */
export const DEFAULT_SQUEEZE = 0.5;
const OVER_COST = 2;
const SKEW_COST = 90;
const SIZE_COST = 0.5;
/**
 * How far every inner point stays from an edge's ends. Mermaid shifts any point within its
 * arrowhead size (4 px) of an end, which kinks the curve and turns the arrowhead sideways.
 */
export const END_CLEARANCE = 8;
/** Half the side of the compact box an arrowhead covers outside an edge's end. */
export const ARROW_HALF = 6;
/** How far Mermaid pulls a line's end back from its box where an arrowhead sits. */
const ARROW_PULL = 4;
/** Steps each segment of d3's basis curve is cut into. */
const BASIS_STEPS = 8;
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
export const DRIFT_COST = 0.5;
/** Minimum spacing between two ports sharing a straight box face. */
const PORT_GAP = 14;

export function finitePositive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function finiteOrZero(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : 0;
}

export function unit(dx: number, dy: number): Point {
  const length = Math.hypot(dx, dy);
  return length > 1e-9 ? { x: dx / length, y: dy / length } : { x: 1, y: 0 };
}

export function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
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
export function hexagonInset(node: Size): number {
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

export function boundedOutlineOf(node: Shaped & Point, grow: number): BoundedPolygon {
  const points = outlineOf(node, grow);
  return { points, bounds: polylineBounds(points) };
}

export function insidePolygon(polygon: BoundedPolygon, point: Point): boolean {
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

export function segmentHitsPolygon(p: Point, q: Point, polygon: BoundedPolygon): boolean {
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

export function rectAround(x: number, y: number, width: number, height: number, inflate = 0): Rect {
  return {
    left: x - width / 2 - inflate,
    top: y - height / 2 - inflate,
    right: x + width / 2 + inflate,
    bottom: y + height / 2 + inflate,
  };
}

export function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  return width > 0 && height > 0 ? width * height : 0;
}

export function inside(rect: Rect, point: Point): boolean {
  return point.x > rect.left && point.x < rect.right && point.y > rect.top && point.y < rect.bottom;
}

/** Liang–Barsky clipping: whether a stretch of the segment lies inside the rectangle. */
export function segmentHitsRect(p: Point, q: Point, rect: Rect): boolean {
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

export function turn(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

export function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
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

export function segments(path: readonly Point[]): [Point, Point][] {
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

export function boundsOf(
  boxes: readonly { x: number; y: number; width: number; height: number }[],
): Rect {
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

export function polylineBounds(points: readonly Point[]): Rect {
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

export function union(a: Rect, b: Rect): Rect {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

export function grown(rect: Rect, by: number): Rect {
  return {
    left: rect.left - by,
    top: rect.top - by,
    right: rect.right + by,
    bottom: rect.bottom + by,
  };
}

/** Whether two rectangles meet, counting a flat one, such as a level line's bounds. */
export function touches(a: Rect, b: Rect): boolean {
  return a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;
}

export function bezier(start: Point, control: Point, end: Point, at: number): Point {
  const rest = 1 - at;
  return {
    x: rest * rest * start.x + 2 * rest * at * control.x + at * at * end.x,
    y: rest * rest * start.y + 2 * rest * at * control.y + at * at * end.y,
  };
}

export function cubic(start: Point, first: Point, second: Point, end: Point, at: number): Point {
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
export function runningLengths(points: readonly Point[]): number[] {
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
export function pointAlong(
  points: readonly Point[],
  lengths: readonly number[],
  distance: number,
): Point {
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

export function borderPoint(box: PlacedBox, direction: Point): Point {
  const extent = reach(box, direction.x, direction.y);
  return { x: box.x + direction.x * extent, y: box.y + direction.y * extent };
}

/** How far a point stands outside a box's outline, along the ray from the box's centre. */
export function clearance(box: PlacedBox, point: Point): number {
  const direction = unit(point.x - box.x, point.y - box.y);
  return Math.hypot(point.x - box.x, point.y - box.y) - reach(box, direction.x, direction.y);
}

/** Where Mermaid docks a line on `box`, given the kept inner point nearest that end. */
export function dockPoint(box: PlacedBox, nearest: Point): Point {
  return borderPoint(box, unit(nearest.x - box.x, nearest.y - box.y));
}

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

/**
 * The line Mermaid draws through docked points, flattened: each end that carries an arrowhead
 * pulled back `ARROW_PULL` toward its neighbour, then d3's `curveBasis` through them all.
 */
export function drawnCurve(
  points: readonly Point[],
  startArrow: boolean,
  endArrow: boolean,
): Point[] {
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
export function chevronsOf(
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

type Face = "top" | "bottom" | "left" | "right";

function portFace(
  box: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">,
  hit: Point,
): Face | null {
  const dx = hit.x - box.x;
  const dy = hit.y - box.y;
  const a = Math.max(1e-6, box.width / 2);
  const b = Math.max(1e-6, box.height / 2);
  if (box.shape === "box") {
    if (Math.abs(dx) / a >= Math.abs(dy) / b) return dx >= 0 ? "right" : "left";
    return dy >= 0 ? "bottom" : "top";
  }
  if (box.shape === "hexagon") {
    const inset = Math.min(box.height / 4, box.width / 2);
    if (Math.abs(dx) <= a - inset + 0.5 && Math.abs(dy) >= b - 1.5) {
      return dy >= 0 ? "bottom" : "top";
    }
  }
  return null;
}

/**
 * Spreads ports that crowd onto the same straight face of a box so arrowheads and departing lines
 * stay at least `PORT_GAP` apart whenever the face has room, keeping non-crossing order.
 */
export function spreadPorts(ports: readonly PortSpec[]): Point[] {
  const out = ports.map((port) => ({ ...port.hit }));
  const groups = new Map<string, { index: number; port: PortSpec; face: Face }[]>();
  ports.forEach((port, index) => {
    const face = portFace(port.box, port.hit);
    if (!face) return;
    const key = `${port.nodeId}\u0000${face}`;
    const list = groups.get(key);
    if (list) list.push({ index, port, face });
    else groups.set(key, [{ index, port, face }]);
  });

  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const first = list[0];
    if (!first) continue;
    const { box, isCylinder } = first.port;
    const horizontal = first.face === "top" || first.face === "bottom";
    let min: number;
    let max: number;
    if (horizontal) {
      const inset = box.shape === "hexagon" ? Math.min(box.height / 4, box.width / 2) + 6 : 10;
      min = box.x - box.width / 2 + inset;
      max = box.x + box.width / 2 - inset;
    } else {
      const topPad = isCylinder ? 14 : 8;
      const bottomPad = isCylinder ? 12 : 8;
      min = box.y - box.height / 2 + topPad;
      max = box.y + box.height / 2 - bottomPad;
    }
    if (max <= min) continue;

    list.sort((a, b) => {
      const ag = horizontal ? a.port.guide.x : a.port.guide.y;
      const bg = horizontal ? b.port.guide.x : b.port.guide.y;
      const ah = horizontal ? a.port.hit.x : a.port.hit.y;
      const bh = horizontal ? b.port.hit.x : b.port.hit.y;
      return ag - bg || ah - bh;
    });

    const spacing = Math.min(PORT_GAP, (max - min) / (list.length - 1));
    const coords = list.map((item) =>
      Math.max(min, Math.min(max, horizontal ? item.port.hit.x : item.port.hit.y)),
    );
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 1; i < coords.length; i++) {
        const prev = coords[i - 1] ?? min;
        const curr = coords[i] ?? min;
        const deficit = prev + spacing - curr;
        if (deficit > 1e-6) {
          coords[i - 1] = Math.max(min, prev - deficit / 2);
          coords[i] = Math.min(max, curr + deficit / 2);
        }
      }
      for (let i = 1; i < coords.length; i++) {
        coords[i] = Math.max(coords[i] ?? min, (coords[i - 1] ?? min) + spacing);
      }
      const over = (coords.at(-1) ?? max) - max;
      if (over > 0) {
        for (let i = coords.length - 1; i >= 0; i--) {
          coords[i] = Math.max(min, (coords[i] ?? min) - over);
          if (i > 0 && (coords[i] ?? min) - (coords[i - 1] ?? min) < spacing) {
            coords[i - 1] = (coords[i] ?? min) - spacing;
          }
        }
      }
    }
    list.forEach((item, at) => {
      const target = out[item.index];
      const coord = coords[at];
      if (!target || coord === undefined) return;
      if (horizontal) target.x = coord;
      else target.y = coord;
    });
  }
  return out;
}

/** How far a drawing's shape is from one that reads well in the panel, in pixels of edge. */
export function shapeCost(width: number, height: number, settings: Settings): number {
  const over = Math.max(0, width - settings.maxWidth);
  const skew = Math.abs(Math.log(width / Math.max(1, height) / settings.aspect));
  return over * OVER_COST + skew * SKEW_COST + Math.sqrt(width * height) * SIZE_COST;
}
