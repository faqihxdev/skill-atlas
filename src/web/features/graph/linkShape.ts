import type { Box } from "../../shared/hooks/useAnimatedBoxes.ts";
import type { LinkEnd } from "./model.ts";

/** Facing cards closer than this align level when they share a row. */
const TIGHT_GAP = 48;
/** Minimum end curvature radius for a single cubic; tighter bends use a smooth rounded channel. */
const MIN_CUBIC_RADIUS = 38;
/** Default gutter width beside a column with no close neighbour to its right. */
const OPEN_GUTTER = 24;
/** Stroke width and port dot radius used when checking clearance around close neighbour dots. */
const STROKE_WIDTH = 1.6;
const PORT_RADIUS = 3;
/** Maximum horizontal spacing (px) between clearance samples along a passing curve. */
const CLEARANCE_STEP = 2.5;
/** Stroke half-width plus anti-aliasing margin used when testing if a link crosses a fade rect. */
const STROKE_PAD = 2;
const round = (value: number) => Math.round(value * 100) / 100;

/** The side a link leaves its source from and reaches its target at: 1 is right, -1 is left. */
function linkSides(
  sourceBox: Box,
  sourceW: number,
  targetBox: Box,
  targetW: number,
): { leave: number; arrive: number } {
  if (targetBox.x >= sourceBox.x + sourceW - 1) return { leave: 1, arrive: -1 };
  if (targetBox.x + targetW <= sourceBox.x + 1) return { leave: -1, arrive: 1 };
  // Both ends sit in the same column, so the link loops out into a gutter: the right one, unless
  // the left edges are closer, as with an open group's frame below a card or bar in its corner.
  const left = Math.abs(targetBox.x - sourceBox.x);
  const right = Math.abs(targetBox.x + targetW - sourceBox.x - sourceW);
  return left < right ? { leave: -1, arrive: -1 } : { leave: 1, arrive: 1 };
}

const sideKey = (node: string, side: number) => `${node}|${side}`;

/** One link as the port layout sees it: its two ends and where they are. */
export interface PortLink {
  sourceId: string;
  source: LinkEnd;
  sourceBox: Box;
  targetId: string;
  target: LinkEnd;
  targetBox: Box;
}

/** Active port dot of an immediate same-row neighbour that longer passing links keep clear of. */
interface Blocker {
  id: string;
  /** The neighbour's facing edge x coordinate. */
  x: number;
  /** The neighbour's port dot y coordinate. */
  y: number;
}

/** Layout context for active ports, gutters and close same-row neighbours. */
export interface Ports {
  /** Vertical centre of each active card side, keyed by `${node}|${side}`. */
  y: ReadonlyMap<string, number>;
  /** Horizontal gap from a card's side to the nearest card beyond it, keyed the same way. */
  gap: ReadonlyMap<string, number>;
  /** Keyed by `${node}|${side}` for immediate same-row active neighbours facing that side. */
  blockers: ReadonlyMap<string, Blocker>;
}

interface Ends {
  leave: number;
  arrive: number;
  sw: number;
  tw: number;
  /** Where the link meets each card's vertical edge. */
  sx: number;
  edgeX: number;
}

function endsOf(link: PortLink): Ends {
  const sw = link.sourceBox.w ?? link.source.w;
  const tw = link.targetBox.w ?? link.target.w;
  const { leave, arrive } = linkSides(link.sourceBox, sw, link.targetBox, tw);
  return {
    leave,
    arrive,
    sw,
    tw,
    sx: round(leave === 1 ? link.sourceBox.x + sw : link.sourceBox.x),
    edgeX: round(arrive === 1 ? link.targetBox.x + tw : link.targetBox.x),
  };
}

/** Facing cards in one row, close enough for a straight connector. */
function closeInRow(a: Box, b: Box, gap: number): boolean {
  return Math.abs(a.y - b.y) < 1 && Math.abs(a.h - b.h) < 1 && gap > 0 && gap < TIGHT_GAP;
}

/**
 * Every active side of a card carries one centred port dot. Records close same-row active
 * neighbours so longer links passing by them curve clear of their dot, plus gutter widths so
 * same-column loops stay inside their own column gap.
 */
export function portLayout(
  links: readonly PortLink[],
  cardBoxes?: ReadonlyMap<string, Box>,
): Ports {
  const activeSides = new Set<string>();
  const place = new Map<string, { box: Box; w: number; h: number }>();
  for (const link of links) {
    const ends = endsOf(link);
    activeSides.add(sideKey(link.sourceId, ends.leave));
    activeSides.add(sideKey(link.targetId, ends.arrive));
    place.set(link.sourceId, { box: link.sourceBox, w: ends.sw, h: link.source.h });
    place.set(link.targetId, { box: link.targetBox, w: ends.tw, h: link.target.h });
  }

  const y = new Map<string, number>();
  for (const key of activeSides) {
    const [node = ""] = key.split("|");
    const at = place.get(node);
    if (at) y.set(key, round(at.box.y + at.h / 2));
  }

  const blockers = new Map<string, Blocker>();
  for (const key of activeSides) {
    const [node = "", sideText = "0"] = key.split("|");
    const side = Number(sideText);
    const at = place.get(node);
    if (!at) continue;
    const edge = side === 1 ? at.box.x + at.w : at.box.x;
    for (const [other, there] of place) {
      if (other === node) continue;
      const facing = side === 1 ? there.box.x : there.box.x + there.w;
      const gap = (facing - edge) * side;
      if (!closeInRow(at.box, there.box, gap)) continue;
      const dotY = y.get(sideKey(other, -side));
      if (dotY !== undefined) blockers.set(key, { id: other, x: round(facing), y: dotY });
    }
  }

  const gap = new Map<string, number>();
  const allCards = cardBoxes ?? new Map([...place].map(([id, item]) => [id, item.box]));
  for (const [node, at] of place) {
    const rightEdge = at.box.x + at.w;
    let toLeft = Number.POSITIVE_INFINITY;
    let toRight = Number.POSITIVE_INFINITY;
    for (const [other, box] of allCards) {
      if (other === node) continue;
      const otherRight = box.x + (box.w ?? 0);
      if (box.x > rightEdge + 1) toRight = Math.min(toRight, box.x - rightEdge);
      if (otherRight < at.box.x - 1) toLeft = Math.min(toLeft, at.box.x - otherRight);
    }
    gap.set(sideKey(node, 1), toRight);
    gap.set(sideKey(node, -1), toLeft);
  }
  return { y, gap, blockers };
}

export interface Point {
  x: number;
  y: number;
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Shape {
  /** The lit line running cleanly from one card's edge dot to the other's. */
  lit: string;
  /** Where the link meets the edge of each card. */
  out: Point;
  in: Point;
  /** The side of each card the link attaches to: 1 is right, -1 is left. */
  outSide: number;
  inSide: number;
  /** Conservative axis-aligned box holding the entire curve and its endpoints. */
  bounds: Bounds;
  /** Flattened curve vertices as packed `[x0, y0, x1, y1, ...]` pairs for fast segment tests. */
  polyline: readonly number[];
}

type Curve = [Point, Point, Point, Point];

function pointAt([a, b, c, d]: Curve, t: number): Point {
  const u = 1 - t;
  const mix = (p: number, q: number, r: number, s: number) =>
    u * u * u * p + 3 * u * u * t * q + 3 * u * t * t * r + t * t * t * s;
  return { x: mix(a.x, b.x, c.x, d.x), y: mix(a.y, b.y, c.y, d.y) };
}

const CHORD_FLATNESS_SQ = 0.75 * 0.75;
const MAX_SUBDIV_DEPTH = 10;

function pointSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  let t = lenSq === 0 ? 0 : ((px - ax) * vx + (py - ay) * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dx = px - (ax + t * vx);
  const dy = py - (ay + t * vy);
  return dx * dx + dy * dy;
}

function subdivideCubic(
  out: number[],
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  depth: number,
): void {
  if (
    depth >= MAX_SUBDIV_DEPTH ||
    (pointSegDistSq(x1, y1, x0, y0, x3, y3) <= CHORD_FLATNESS_SQ &&
      pointSegDistSq(x2, y2, x0, y0, x3, y3) <= CHORD_FLATNESS_SQ)
  ) {
    out.push(x3, y3);
    return;
  }
  const m01x = (x0 + x1) * 0.5;
  const m01y = (y0 + y1) * 0.5;
  const m12x = (x1 + x2) * 0.5;
  const m12y = (y1 + y2) * 0.5;
  const m23x = (x2 + x3) * 0.5;
  const m23y = (y2 + y3) * 0.5;
  const m012x = (m01x + m12x) * 0.5;
  const m012y = (m01y + m12y) * 0.5;
  const m123x = (m12x + m23x) * 0.5;
  const m123y = (m12y + m23y) * 0.5;
  const mx = (m012x + m123x) * 0.5;
  const my = (m012y + m123y) * 0.5;
  subdivideCubic(out, x0, y0, m01x, m01y, m012x, m012y, mx, my, depth + 1);
  subdivideCubic(out, mx, my, m123x, m123y, m23x, m23y, x3, y3, depth + 1);
}

/** Flattens a cubic to within 0.75 px so long edges keep accurate bend intersections. */
function appendCubicFlat(out: number[], curve: Curve, includeStart: boolean): void {
  if (includeStart) out.push(curve[0].x, curve[0].y);
  subdivideCubic(
    out,
    curve[0].x,
    curve[0].y,
    curve[1].x,
    curve[1].y,
    curve[2].x,
    curve[2].y,
    curve[3].x,
    curve[3].y,
    0,
  );
}

function segmentIntersectsBox(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  if (
    (x0 < minX && x1 < minX) ||
    (x0 > maxX && x1 > maxX) ||
    (y0 < minY && y1 < minY) ||
    (y0 > maxY && y1 > maxY)
  ) {
    return false;
  }
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (p === 0) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  return (
    clip(-dx, x0 - minX) &&
    clip(dx, maxX - x0) &&
    clip(-dy, y0 - minY) &&
    clip(dy, maxY - y0) &&
    t0 <= t1
  );
}

/** True when `shape`'s curve crosses `rect`, padded by `pad` px for stroke width. */
export function shapeIntersectsRect(shape: Shape, rect: Rect, pad = STROKE_PAD): boolean {
  const minX = rect.x - pad;
  const minY = rect.y - pad;
  const maxX = rect.x + rect.w + pad;
  const maxY = rect.y + rect.h + pad;
  if (
    shape.bounds.maxX < minX ||
    shape.bounds.minX > maxX ||
    shape.bounds.maxY < minY ||
    shape.bounds.minY > maxY
  ) {
    return false;
  }
  const pts = shape.polyline;
  for (let at = 2; at + 1 < pts.length; at += 2) {
    const x0 = pts[at - 2];
    const y0 = pts[at - 1];
    const x1 = pts[at];
    const y1 = pts[at + 1];
    if (
      x0 !== undefined &&
      y0 !== undefined &&
      x1 !== undefined &&
      y1 !== undefined &&
      segmentIntersectsBox(x0, y0, x1, y1, minX, minY, maxX, maxY)
    ) {
      return true;
    }
  }
  return false;
}

function sampleCount(curve: Curve): number {
  const span = Math.abs(curve[3].x - curve[0].x) + Math.abs(curve[3].y - curve[0].y) * 0.25;
  return Math.max(48, Math.ceil(span / CLEARANCE_STEP));
}

/** True when every sampled point along `curve` stays clear of `blocker`'s port dot. */
function curveClearsBlocker(curve: Curve, blocker: Blocker): boolean {
  const minDist = PORT_RADIUS + STROKE_WIDTH + 1.5;
  const steps = sampleCount(curve);
  for (let step = 0; step <= steps; step += 1) {
    const point = pointAt(curve, step / steps);
    if (Math.hypot(point.x - blocker.x, point.y - blocker.y) < minDist) return false;
  }
  return true;
}

/**
 * Builds a symmetric rounded-channel path from `out` into a vertical rail at `midX` and back
 * out into `into`, keeping generous, even bend radii at both ends.
 */
function buildChannel(
  out: Point,
  into: Point,
  leave: number,
  arrive: number,
  midX: number,
): { lit: string; points: Point[]; polyline: number[] } {
  const dy = into.y - out.y;
  const ady = Math.abs(dy);
  const sgn = Math.sign(dy) || 1;
  const dxOut = Math.abs(midX - out.x);
  const dxIn = Math.abs(into.x - midX);
  const turnHOut = Math.min(ady / 2, Math.max(12, Math.min(24, dxOut * 1.15)));
  const turnHIn = Math.min(ady / 2, Math.max(12, Math.min(24, dxIn * 1.15)));
  const hOut = dxOut * 0.7;
  const hIn = dxIn * 0.7;
  const vOut = turnHOut * 0.56;
  const vIn = turnHIn * 0.56;
  const p1 = { x: round(midX), y: round(out.y + sgn * turnHOut) };
  const p2 = { x: round(midX), y: round(into.y - sgn * turnHIn) };
  const cOut: Curve = [
    out,
    { x: round(out.x + leave * hOut), y: out.y },
    { x: round(midX), y: round(p1.y - sgn * vOut) },
    p1,
  ];
  const cIn: Curve = [
    p2,
    { x: round(midX), y: round(p2.y + sgn * vIn) },
    { x: round(into.x + arrive * hIn), y: into.y },
    into,
  ];
  const hasVert = Math.abs(p2.y - p1.y) > 0.5;
  const segments = [
    `C${cOut[1].x},${cOut[1].y} ${cOut[2].x},${cOut[2].y} ${cOut[3].x},${cOut[3].y}`,
    ...(hasVert ? [`L${p2.x},${p2.y}`] : []),
    `C${cIn[1].x},${cIn[1].y} ${cIn[2].x},${cIn[2].y} ${cIn[3].x},${cIn[3].y}`,
  ];
  const polyline: number[] = [];
  appendCubicFlat(polyline, cOut, true);
  if (hasVert) polyline.push(p2.x, p2.y);
  appendCubicFlat(polyline, cIn, false);
  return {
    lit: `M${out.x},${out.y} ${segments.join(" ")}`,
    points: [...cOut, ...cIn],
    polyline,
  };
}

/**
 * Tilts the outgoing handle of a cubic leaving a port dot so it curves smoothly around a close
 * same-row neighbour's dot in one segment without a tight kink.
 */
function tiltClearOfLeaveBlocker(
  out: Point,
  end: Point,
  c2: Point,
  leave: number,
  leaveBlocker: Blocker,
  sourceMid: number,
): Curve {
  const span = Math.abs(end.x - out.x);
  const bx = Math.min(65, span * 0.45);
  const preferredDir = end.y > out.y ? 1 : end.y < out.y ? -1 : out.y >= sourceMid ? 1 : -1;
  const dirs = [preferredDir, -preferredDir];
  const scales = [0.65, 0.9, 1.25, 1.7, 2.3, 3.0];
  for (const dir of dirs) {
    for (const scale of scales) {
      const targetPull = dir === preferredDir ? Math.min(Math.abs(end.y - out.y) * 0.45, 85) : 0;
      const lift = Math.max(bx * scale, targetPull);
      const candidate: Curve = [
        out,
        { x: round(out.x + leave * bx), y: round(out.y + dir * lift) },
        c2,
        end,
      ];
      if (curveClearsBlocker(candidate, leaveBlocker)) return candidate;
    }
  }
  const lift = bx * 0.95;
  return [out, { x: round(out.x + leave * bx), y: round(out.y + preferredDir * lift) }, c2, end];
}

function boundsOf(points: readonly Point[]): Bounds {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { minX, minY, maxX, maxY };
}

export function linkShape(
  source: LinkEnd,
  sourceBox: Box,
  sourceId: string,
  target: LinkEnd,
  targetBox: Box,
  targetId: string,
  /** Layout context from `portLayout`. */
  ports: Ports,
): Shape {
  const ends = endsOf({ sourceId, source, sourceBox, targetId, target, targetBox });
  const { leave, arrive, sx, edgeX } = ends;
  const sy = ports.y.get(sideKey(sourceId, leave)) ?? round(sourceBox.y + source.h / 2);
  const ty = ports.y.get(sideKey(targetId, arrive)) ?? round(targetBox.y + target.h / 2);
  const out = { x: sx, y: sy };
  const into = { x: edgeX, y: ty };

  const facing = leave !== arrive;
  const span = Math.abs(edgeX - sx);
  const ady = Math.abs(ty - sy);

  // Same-row close neighbours take one clean level connector.
  if (facing && span < TIGHT_GAP && ady <= 1) {
    return {
      lit: `M${sx},${sy} L${edgeX},${ty}`,
      out,
      in: into,
      outSide: leave,
      inSide: arrive,
      bounds: boundsOf([out, into]),
      polyline: [sx, sy, edgeX, ty],
    };
  }

  // Same-column links loop cleanly down the vertical gutter beside the column without crossing
  // into the adjacent column of cards.
  if (!facing) {
    const gap = Math.min(
      ports.gap.get(sideKey(sourceId, leave)) ?? OPEN_GUTTER * 2,
      ports.gap.get(sideKey(targetId, arrive)) ?? OPEN_GUTTER * 2,
    );
    const gutter = gap < 42 ? round(Math.max(15.5, gap * 0.5)) : OPEN_GUTTER;
    const midX = round(leave * Math.max(leave * sx, leave * edgeX) + leave * gutter);
    const channel = buildChannel(out, into, leave, arrive, midX);
    return {
      lit: channel.lit,
      out,
      in: into,
      outSide: leave,
      inSide: arrive,
      bounds: boundsOf(channel.points),
      polyline: channel.polyline,
    };
  }

  // Narrow/lane gaps switch to a smooth rounded channel whenever a single cubic would bend too
  // tightly near its ends; wide cross-column spans stay sweeping cubics.
  const bend = Math.min(180, span * 0.5);
  const endRadius = ady < 0.5 ? Number.POSITIVE_INFINITY : (1.5 * bend * bend) / ady;
  if (span < 80 && endRadius < MIN_CUBIC_RADIUS) {
    const midX = round((sx + edgeX) / 2);
    const channel = buildChannel(out, into, leave, arrive, midX);
    return {
      lit: channel.lit,
      out,
      in: into,
      outSide: leave,
      inSide: arrive,
      bounds: boundsOf(channel.points),
      polyline: channel.polyline,
    };
  }

  // Active same-row close neighbour strictly between `out` and `into`.
  const leaveCandidate = ports.blockers.get(sideKey(sourceId, leave));
  const leaveBlocker =
    leaveCandidate &&
    leaveCandidate.id !== targetId &&
    (leaveCandidate.x - out.x) * leave > 0 &&
    (into.x - leaveCandidate.x) * leave > 0
      ? leaveCandidate
      : undefined;
  const sourceMid = sourceBox.y + source.h / 2;

  let main: Curve = [
    out,
    { x: round(sx + leave * bend), y: sy },
    { x: round(edgeX + arrive * bend), y: ty },
    into,
  ];

  if (leaveBlocker && !curveClearsBlocker(main, leaveBlocker)) {
    main = tiltClearOfLeaveBlocker(out, into, main[2], leave, leaveBlocker, sourceMid);
  }

  const polyline: number[] = [];
  appendCubicFlat(polyline, main, true);

  return {
    lit: `M${sx},${sy} C${main[1].x},${main[1].y} ${main[2].x},${main[2].y} ${edgeX},${ty}`,
    out,
    in: into,
    outSide: leave,
    inSide: arrive,
    bounds: boundsOf(main),
    polyline,
  };
}
