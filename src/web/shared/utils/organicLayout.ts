/**
 * Compact organic layout for flowcharts, as pure geometry: measured boxes in, centres and edge
 * routes out. It never touches the DOM, so tests run it exactly as the browser does.
 */

import {
  ARROW_HALF,
  bezier,
  borderPoint,
  boundedOutlineOf,
  boundsOf,
  chevronsOf,
  clearance,
  cubic,
  DEFAULT_ASPECT,
  DEFAULT_EDGE_GAP,
  DEFAULT_GAP,
  DEFAULT_MAX_WIDTH,
  DEFAULT_SQUEEZE,
  dockEdgePoints,
  dockPoint,
  drawnCurve,
  DRIFT_COST,
  END_CLEARANCE,
  faceNormal,
  finiteOrZero,
  finitePositive,
  grown,
  hexagonInset,
  inside,
  insidePolygon,
  overlapArea,
  pointAlong,
  polylineBounds,
  rectAround,
  runningLengths,
  segmentHitsPolygon,
  segmentHitsRect,
  segments,
  segmentsCross,
  shapeCost,
  spreadPorts,
  sum,
  touches,
  turn,
  union,
  unit,
  type DrawnLine,
  type OrganicEdgeInput,
  type OrganicInput,
  type OrganicLayout,
  type OrganicNodeInput,
  type OrganicOptions,
  type Outline,
  type PlacedBox,
  type Point,
  type PortSpec,
  type Rect,
  type RoutedEdge,
  type Settings,
  type Shaped,
} from "./organicGeometry.ts";
import {
  assignRanks,
  buildPairs,
  CROSS_COST,
  crossingPairs,
  edgeLengthSum,
  ENTRY_COST,
  entryDrop,
  LABEL_LINE_COST,
  LENGTH_COST,
  markBackEdges,
  neighboursOf,
  packComponents,
  relax,
  roughCost,
  seedLayouts,
  settle,
  sharesEnd,
  splitComponents,
  SWEEPS,
  UNDER_COST,
  type LevelEdge,
  type LevelLink,
  type LevelNode,
} from "./organicSeed.ts";

export {
  dockEdgePoints,
  faceNormal,
  spreadPorts,
  type DrawnLine,
  type OrganicEdgeInput,
  type OrganicInput,
  type OrganicLayout,
  type OrganicNodeInput,
  type Outline,
  type PlacedBox,
  type Point,
  type PortSpec,
  type RoutedEdge,
};

const GROUP_PAD = 12;
const TITLE_GAP = 6;
const CURVE_SAMPLES = 8;
const UNTANGLE_TRIAL_SWEEPS = 50;
const UNTANGLE_TRIAL_LANE_PASSES = 10;
/** Starts finished in full, fallback cap for flawed drawings, and sweeps per quick trial. */
const FINALISTS = 4;
const LAST_RESORT = 12;
const TRIAL_SWEEPS = 45;
/** How much harder a finished drawing that is still wider than `maxWidth` is pressed. */
const PRESS = 6;
/** Router costs: a label over another edge's line, and each place two lines cross. */
const LABEL_ON_LINE = 320;
const LINE_CROSS = 160;
/** Space round each box a typical drawing needs, for judging the width a large piece must have. */
const ROOM = 44;
/** Spacing of the coarse spots tried when relocating a tangled box. */
const GRID_STEP = 55;
/** Line comparisons a tangled piece may spend before it settles for the best drawing so far. */
const EFFORT = 2e6;
/** Whole drawings judged while flipping group internals to reduce cross-boundary flaws. */
const GROUP_TRIES = 40;
/** Shares of a line's length the router tries its label at, nearest the middle first. */
const ROUTE_SHARES = [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8];
/**
 * A best bend that costs this much clips a box, hides a label or an arrowhead, wraps onto a far
 * side or crosses several lines, so curves anchored on facing sides are tried too.
 */
const PORT_TRIGGER = 100;
/** Least gap between a label and a box or another label. */
const LABEL_CLEAR = 2;
/** Shares of a line's length a label may sit at, nearest the middle first. */
const LABEL_SHARES = [0.5, ...Array.from({ length: 14 }, (_, at) => (at + 1) * 0.025)].flatMap(
  (offset, at) => (at === 0 ? [offset] : [0.5 - offset, 0.5 + offset]),
);

// ---------------------------------------------------------------------------------------------
// Edge routes and label places, once every box sits where it ends up.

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
 * a corner, hides its label or wraps onto a far side.
 */
function portCurves(source: PlacedBox, target: PlacedBox): Curve[] {
  const curves: Curve[] = [];
  const outs = portDirections(source, target);
  const ins = portDirections(target, source);
  outs.forEach((out, outAt) => {
    const start = borderPoint(source, out);
    ins.forEach((back, backAt) => {
      if (outAt === 0 && backAt === 0) return;
      const end = borderPoint(target, back);
      const gap = { x: end.x - start.x, y: end.y - start.y };
      const chord = Math.hypot(gap.x, gap.y);
      const turnCross = out.x * back.y - out.y * back.x;
      const lead = Math.abs(turnCross) > 0.2 ? (gap.x * back.y - gap.y * back.x) / turnCross : 0;
      const tail = Math.abs(turnCross) > 0.2 ? (gap.x * out.y - gap.y * out.x) / turnCross : 0;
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
  paths: RoutedPath[];
  bundleOffsets: Map<string, number[]>;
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

function arrowRect(end: Point, outward?: Point): Rect {
  const cx = outward ? end.x + outward.x * ARROW_HALF : end.x;
  const cy = outward ? end.y + outward.y * ARROW_HALF : end.y;
  return rectAround(cx, cy, ARROW_HALF * 2, ARROW_HALF * 2);
}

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
    arrows.push({
      rect: arrowRect(dock, unit(first.x - dock.x, first.y - dock.y)),
      to: source.id,
    });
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
    const insideArea = overlapArea(rect, groupRect);
    if (insideArea > 0 && insideArea < area) cost += 40;
  }
  for (const path of context.paths) {
    if (!touches(rect, path.bounds)) continue;
    for (const [p, q] of path.segs) {
      if (segmentHitsRect(p, q, rect)) {
        cost += LABEL_ON_LINE;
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
    const reachOut = 22;
    const at = (out: number, along: number): Point => ({
      x: box.x + side.x * (depth + out) - side.y * along,
      y: box.y + side.y * (depth + out) + side.x * along,
    });
    const loop = [
      at(END_CLEARANCE, -spread),
      at(reachOut, -spread - 6),
      at(reachOut, spread + 6),
      at(END_CLEARANCE, spread),
    ];
    const extent = labelWidth * Math.abs(side.x) + labelHeight * Math.abs(side.y);
    const label = hasLabel(edge) ? at(reachOut + 6 + extent / 2, 0) : at(reachOut, 0);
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
 * none is.
 */
function keptPoints(curve: Curve, source: PlacedBox, target: PlacedBox): Point[] {
  const inner = curve.samples.slice(1, -1);
  const clear = inner.filter(
    (point) =>
      clearance(source, point) >= END_CLEARANCE && clearance(target, point) >= END_CLEARANCE,
  );
  return clear.length > 0 ? clear : [inner[Math.floor(inner.length / 2)] ?? curve.at(0.5)];
}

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
    const kept = keptPoints(curve, source, target);
    const firstKept = kept[0] ?? curve.start;
    const lastKept = kept.at(-1) ?? curve.end;
    const startDock = dockPoint(source, firstKept);
    const startFace = faceNormal(source, startDock);
    if (startFace.x * direction.x + startFace.y * direction.y < -0.15) cost += 300;
    const endDock = dockPoint(target, lastKept);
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
        for (const [p, q] of lines) if (segmentsCross(p, q, a, b)) cost += LINE_CROSS;
      }
      if (best && cost >= best.cost) return;
    }
    for (const rect of context.labels) {
      if (!touches(curveBounds, rect)) continue;
      for (const [p, q] of lines) {
        if (segmentHitsRect(p, q, rect)) {
          cost += LABEL_ON_LINE;
          break;
        }
      }
    }
    if (best && cost >= best.cost) return;
    const ownArrows = arrowsAt(source, firstKept, target, lastKept, edge);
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
    labels: boxes.flatMap(({ x, y, height, title }) =>
      title
        ? [rectAround(x, y - height / 2 + 4 + title.height / 2, title.width + 8, title.height + 6)]
        : [],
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
    title
      ? [rectAround(x, y - height / 2 + 4 + title.height / 2, title.width + 8, title.height + 6)]
      : [],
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
        const insideArea = overlapArea(rect, frame);
        if (insideArea > 0 && insideArea < area) cost += 40;
      }
      for (const other of drawn) {
        if (other.line === line || !touches(rect, other.bounds)) continue;
        for (const [p, q] of other.segs) {
          if (segmentHitsRect(p, q, rect)) {
            cost += LABEL_ON_LINE;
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

// ---------------------------------------------------------------------------------------------
// Judging finished drawings, whole-branch untangling, and the multi-start tournament.

/** Each edge's line as Mermaid will draw it: ports spread along each side, docked, then curved. */
function drawEdges(
  boxes: readonly PlacedBox[],
  edges: readonly OrganicEdgeInput[],
  routes: readonly RoutedEdge[],
): DrawnLine[] {
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const inputs = new Map(edges.map((edge) => [edge.id, edge]));
  const ports: PortSpec[] = [];
  const items = routes.flatMap((route) => {
    const edge = inputs.get(route.id);
    const source = edge && byId.get(edge.source);
    const target = edge && byId.get(edge.target);
    const first = route.points[1];
    const last = route.points.at(-2);
    if (!edge || !source || !target || !first || !last) return [];
    const at = ports.length;
    if (source !== target) {
      ports.push(
        { nodeId: source.id, box: source, hit: dockPoint(source, first), guide: first },
        { nodeId: target.id, box: target, hit: dockPoint(target, last), guide: last },
      );
    }
    return [{ edge, route, source, target, at }];
  });
  const spread = spreadPorts(ports);
  return items.map(({ edge, route, source, target, at }) => {
    const startArrow = edge.startArrow === true;
    const endArrow = edge.endArrow !== false;
    const startHit = spread[at];
    const endHit = spread[at + 1];
    const loop = source === target || !startHit || !endHit;
    const points = loop
      ? route.points.slice(1, -1)
      : dockEdgePoints(route.points, source, target, startHit, endHit, startArrow, endArrow);
    return {
      id: edge.id,
      points: drawnCurve(points, startArrow, endArrow),
      startArrow,
      endArrow,
      labelWidth: edge.labelWidth,
      labelHeight: edge.labelHeight,
      fixed: loop ? route.label : undefined,
    };
  });
}

interface Flaws {
  /** Pairs of drawn lines that cross away from a box they share. */
  crossings: number;
  /** Lines that run under a box they do not join. */
  under: number;
  /** Labels over a box, another label, or an arrowhead chevron. */
  labelBoxes: number;
  /** Labels over another edge's line. */
  labelLines: number;
}

/** Counts what a reader would call wrong in a finished drawing. */
function countFlaws(
  boxes: readonly PlacedBox[],
  edges: readonly OrganicEdgeInput[],
  lines: readonly DrawnLine[],
  spots: ReadonlyMap<string, Point>,
): Flaws {
  const flaws: Flaws = { crossings: 0, under: 0, labelBoxes: 0, labelLines: 0 };
  const leaves = boxes.filter((box) => !box.isGroup);
  const leafOutlines = leaves.map((box) => ({
    box,
    rect: rectAround(box.x, box.y, box.width, box.height),
    innerPoly: boundedOutlineOf(box, -2),
  }));
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const inputs = new Map(edges.map((edge) => [edge.id, edge]));
  const drawn = lines.map((line) => {
    const edge = inputs.get(line.id);
    const spot = spots.get(line.id);
    const width = finiteOrZero(line.labelWidth);
    const height = finiteOrZero(line.labelHeight);
    const lengths = runningLengths(line.points);
    return {
      ends: [edge?.source ?? "", edge?.target ?? ""],
      segs: segments(line.points),
      bounds: polylineBounds(line.points),
      chevrons: chevronsOf(line.points, lengths, line.startArrow, line.endArrow),
      label: spot && width > 0 && height > 0 ? rectAround(spot.x, spot.y, width, height) : null,
    };
  });
  const allChevrons = drawn.flatMap((item) => item.chevrons);
  drawn.forEach((line, at) => {
    for (const { box, innerPoly } of leafOutlines) {
      if (line.ends.includes(box.id)) continue;
      if (
        touches(line.bounds, innerPoly.bounds) &&
        line.segs.some(([p, q]) => segmentHitsPolygon(p, q, innerPoly))
      ) {
        flaws.under += 1;
      }
    }
    for (const other of drawn.slice(at + 1)) {
      if (!touches(line.bounds, other.bounds)) continue;
      const shared = line.ends
        .filter((id) => other.ends.includes(id))
        .flatMap((id) => {
          const box = byId.get(id);
          return box ? [rectAround(box.x, box.y, box.width, box.height, 6)] : [];
        });
      const crosses = line.segs.some(([p, q]) =>
        other.segs.some(([a, b]) => {
          if (!segmentsCross(p, q, a, b)) return false;
          if (shared.length === 0) return true;
          const from = turn(a, b, p);
          const denom = from - turn(a, b, q);
          if (Math.abs(denom) < 1e-12) return false;
          const t = from / denom;
          const point = { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
          return !shared.some((rect) => inside(rect, point));
        }),
      );
      if (crosses) flaws.crossings += 1;
    }
    const label = line.label;
    if (!label) return;
    for (const { rect } of leafOutlines) {
      if (overlapArea(label, rect) > 0) flaws.labelBoxes += 1;
    }
    for (const chevron of allChevrons) {
      if (overlapArea(label, chevron) > 0) flaws.labelBoxes += 1;
    }
    drawn.forEach((other, otherAt) => {
      if (other === line) return;
      if (otherAt > at && other.label && overlapArea(label, other.label) > 0) {
        flaws.labelBoxes += 1;
      }
      if (
        touches(label, other.bounds) &&
        other.segs.some(([p, q]) => segmentHitsRect(p, q, label))
      ) {
        flaws.labelLines += 1;
      }
    });
  });
  return flaws;
}

/** Judges centre positions by the lines and labels Mermaid will draw for them. */
function drawnCost(
  members: readonly LevelNode[],
  edges: readonly LevelEdge[],
  entry: LevelNode,
  bands: number,
  settings: Settings,
): { cost: number; flawed: boolean; flaws: Flaws; width: number } {
  const boxes: PlacedBox[] = members.map((node) => ({
    id: node.id,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    shape: node.shape,
    isGroup: false,
    parentId: null,
  }));
  const inputs: OrganicEdgeInput[] = edges.map((edge, at) => ({
    id: `${at}`,
    source: edge.from.id,
    target: edge.to.id,
    labelWidth: edge.labelWidth,
    labelHeight: edge.labelHeight,
    startArrow: edge.startArrow,
    endArrow: edge.endArrow,
  }));
  const lines = drawEdges(boxes, inputs, routeOrganicEdges(boxes, inputs));
  const spots = placeEdgeLabels(boxes, lines);
  const flaws = countFlaws(boxes, inputs, lines, spots);
  let bounds = boundsOf(members);
  let length = 0;
  for (const line of lines) {
    bounds = union(bounds, polylineBounds(line.points));
    length += runningLengths(line.points).at(-1) ?? 0;
    const spot = spots.get(line.id);
    if (spot && line.labelWidth && line.labelHeight) {
      bounds = union(bounds, rectAround(spot.x, spot.y, line.labelWidth, line.labelHeight));
    }
  }
  const wrong =
    flaws.crossings * CROSS_COST +
    (flaws.under + flaws.labelBoxes) * UNDER_COST +
    flaws.labelLines * LABEL_LINE_COST;
  const cost =
    wrong +
    length * LENGTH_COST +
    shapeCost(bounds.right - bounds.left, bounds.bottom - bounds.top, settings) +
    entryDrop(members, entry, settings, bands) * ENTRY_COST;
  return { cost, flawed: wrong > 0, flaws, width: bounds.right - bounds.left };
}

interface Snap {
  x: number;
  y: number;
  band: number;
  flowX: number;
  flowY: number;
}

const capture = (members: readonly LevelNode[]): Snap[] =>
  members.map(({ x, y, band, flowX, flowY }) => ({ x, y, band, flowX, flowY }));

function restore(members: readonly LevelNode[], snap: readonly Snap[]): void {
  members.forEach((node, at) => {
    const saved = snap[at];
    if (saved) Object.assign(node, saved);
  });
}

/** The connected pieces a component falls into when `cut` is removed. */
function piecesWithout(members: readonly LevelNode[], cut: readonly LevelNode[]): LevelNode[][] {
  const seen = new Set<LevelNode>(cut);
  const pieces: LevelNode[][] = [];
  for (const start of members) {
    if (seen.has(start)) continue;
    seen.add(start);
    const piece = [start];
    for (const node of piece) {
      for (const other of node.neighbours) {
        if (seen.has(other)) continue;
        seen.add(other);
        piece.push(other);
      }
    }
    pieces.push(piece);
  }
  return pieces;
}

/**
 * Ways to turn part of a drawing over: whatever hangs off one box, or between two, mirrored across
 * the line through them. A whole branch moves at once, whatever its length.
 */
function flipMoves(
  members: readonly LevelNode[],
  pairs: readonly [LevelEdge, LevelEdge][],
): { piece: LevelNode[]; through: Point; along: Point }[] {
  const moves: { piece: LevelNode[]; through: Point; along: Point }[] = [];
  const tangled = new Set(pairs.flat().flatMap((edge) => [edge.from, edge.to]));
  const cuts: LevelNode[][] = [];
  members.forEach((a, at) => {
    if (a.neighbours.length > 1) cuts.push([a]);
    for (const b of members.slice(at + 1)) {
      if (a.neighbours.length > 1 && b.neighbours.length > 1) cuts.push([a, b]);
    }
  });
  for (const cut of cuts) {
    const [a, b] = cut;
    if (!a) continue;
    const pieces = piecesWithout(members, cut);
    if (pieces.length < 2 && b === undefined) continue;
    for (const piece of pieces) {
      if (piece.length * 2 > members.length + 2 || !piece.some((node) => tangled.has(node))) {
        continue;
      }
      if (
        b &&
        !(
          piece.some((node) => node.neighbours.includes(a)) &&
          piece.some((node) => node.neighbours.includes(b))
        )
      ) {
        continue;
      }
      const middle = {
        x: sum(piece.map((node) => node.x)) / piece.length,
        y: sum(piece.map((node) => node.y)) / piece.length,
      };
      const end = b ?? middle;
      moves.push({ piece, through: a, along: unit(end.x - a.x, end.y - a.y) });
      if (!b) {
        const out = unit(middle.x - a.x, middle.y - a.y);
        moves.push({ piece, through: a, along: { x: -out.y, y: out.x } });
      }
    }
  }
  return moves;
}

/** Removes crossings left after relaxing by turning whole branches over, then swapping boxes. */
function untangle(
  members: readonly LevelNode[],
  edges: readonly LevelEdge[],
  entry: LevelNode,
  bands: number,
  settings: Settings,
  effort: { left: number },
): void {
  for (let round = 0; round < 4 && effort.left > 0; round++) {
    const pairs = crossingPairs(edges);
    if (pairs.length === 0) return;
    const start = capture(members);
    const now = roughCost(members, edges, entry, bands, settings);
    const trials: { snap: Snap[]; crossings: number; length: number }[] = [];
    const consider = (moved: ReadonlySet<LevelNode>) => {
      const own = edges.filter((edge) => moved.has(edge.from) || moved.has(edge.to));
      const ownSet = new Set(own);
      let crossings = pairs.filter(([a, b]) => !ownSet.has(a) && !ownSet.has(b)).length;
      own.forEach((edge, at) => {
        for (const other of edges) {
          if (sharesEnd(edge, other) || (ownSet.has(other) && own.indexOf(other) < at)) continue;
          if (segmentsCross(edge.from, edge.to, other.from, other.to)) crossings += 1;
        }
      });
      effort.left -= own.length * edges.length;
      if (crossings < pairs.length) {
        trials.push({ snap: capture(members), crossings, length: edgeLengthSum(edges) });
      }
      restore(members, start);
    };
    for (const { piece, through, along } of flipMoves(members, pairs)) {
      for (const node of piece) {
        const dx = node.x - through.x;
        const dy = node.y - through.y;
        const kept = (dx * along.x + dy * along.y) * 2;
        node.x = through.x + kept * along.x - dx;
        node.y = through.y + kept * along.y - dy;
      }
      consider(new Set(piece));
    }
    const ends = [...new Set(pairs.flat().flatMap((edge) => [edge.from, edge.to]))];
    for (const a of ends) {
      if (a === entry) continue;
      if (effort.left <= 0) break;
      for (const b of members) {
        if (b === a || b === entry) continue;
        const { x, y, band, flowX, flowY } = a;
        Object.assign(a, { x: b.x, y: b.y, band: b.band, flowX: b.flowX, flowY: b.flowY });
        Object.assign(b, { x, y, band, flowX, flowY });
        consider(new Set([a, b]));
      }
      for (const edge of pairs.flat()) {
        if (edge.from === a || edge.to === a) continue;
        const along = unit(edge.to.x - edge.from.x, edge.to.y - edge.from.y);
        const dx = a.x - edge.from.x;
        const dy = a.y - edge.from.y;
        const kept = (dx * along.x + dy * along.y) * 2;
        a.x = edge.from.x + kept * along.x - dx;
        a.y = edge.from.y + kept * along.y - dy;
        consider(new Set([a]));
      }
      const area = boundsOf(members);
      const own = edges.filter((edge) => edge.from === a || edge.to === a);
      let spot: Point | null = null;
      let fewest = Number.POSITIVE_INFINITY;
      for (let x = area.left - 40; x <= area.right + 40; x += GRID_STEP) {
        for (let y = area.top - 30; y <= area.bottom + 30; y += GRID_STEP * 0.7) {
          if (
            members.some(
              (node) =>
                node !== a &&
                Math.abs(node.x - x) < node.halfW &&
                Math.abs(node.y - y) < node.halfH,
            )
          ) {
            continue;
          }
          a.x = x;
          a.y = y;
          let score = edgeLengthSum(own) / 1e5;
          for (const edge of own) {
            for (const other of edges) {
              if (sharesEnd(edge, other)) continue;
              if (segmentsCross(edge.from, edge.to, other.from, other.to)) score += 1;
            }
          }
          effort.left -= own.length * edges.length;
          if (score < fewest) {
            fewest = score;
            spot = { x, y };
          }
        }
      }
      restore(members, start);
      if (spot) {
        a.x = spot.x;
        a.y = spot.y;
        consider(new Set([a]));
      }
    }
    trials.sort((a, b) => a.crossings - b.crossings || a.length - b.length);
    let best: { snap: Snap[]; cost: number; crossings: number } | null = null;
    for (const trial of trials.slice(0, 5)) {
      restore(members, trial.snap);
      relax(members, entry, bands, settings, UNTANGLE_TRIAL_SWEEPS, UNTANGLE_TRIAL_LANE_PASSES);
      settle(members, settings.gap);
      effort.left -= UNTANGLE_TRIAL_SWEEPS * members.length * edges.length * 0.5;
      const after = roughCost(members, edges, entry, bands, settings);
      if (!best || after.cost < best.cost) best = { snap: capture(members), ...after };
    }
    if (!best || best.crossings >= now.crossings) {
      restore(members, start);
      return;
    }
    restore(members, best.snap);
  }
}

/**
 * Lays out one connected piece: many cheap starts judged by straight lines, then the top finalists
 * finished, routed, docked and labelled so the winning layout is chosen by what readers see.
 */
function layoutPiece(members: readonly LevelNode[], entry: LevelNode, base: Settings): void {
  const edges = members.flatMap((node) => node.out).sort((a, b) => a.order - b.order);
  const area = sum(members.map((node) => (node.width + ROOM) * (node.height + ROOM)));
  const settings = { ...base, maxWidth: Math.max(base.maxWidth, Math.sqrt(area)) };
  buildPairs(members, settings);
  const large = members.length > 32;
  const seeds = seedLayouts(members, settings, large ? 1 : members.length > 20 ? 2 : 3);
  const tried = seeds.map((seed) => {
    seed.place();
    relax(members, entry, seed.bands, settings, TRIAL_SWEEPS, 6);
    settle(members, settings.gap);
    return {
      bands: seed.bands,
      snap: capture(members),
      ...roughCost(members, edges, entry, seed.bands, settings),
    };
  });
  tried.sort((a, b) => a.cost - b.cost);
  const starts = tried.filter(
    (item, at) => Math.abs(item.cost - (tried[at - 1]?.cost ?? -9)) > 0.5,
  );
  let best: { cost: number; flawed: boolean; snap: Snap[] } | null = null;
  const enough = large ? 2 : FINALISTS;
  const limit = large ? 4 : LAST_RESORT;
  const effort = { left: large ? EFFORT * 0.5 : EFFORT };

  for (const [at, start] of starts.slice(0, limit).entries()) {
    if (at >= enough && best && (!best.flawed || effort.left <= 0)) break;
    restore(members, start.snap);
    if (start.crossings > 0) untangle(members, edges, entry, start.bands, settings, effort);
    for (const squeeze of [DEFAULT_SQUEEZE, DEFAULT_SQUEEZE * PRESS]) {
      relax(members, entry, start.bands, { ...settings, squeeze });
      settle(members, settings.gap);
      effort.left -= SWEEPS * members.length * edges.length * 0.5;
      const drawn = drawnCost(members, edges, entry, start.bands, settings);
      const baseSnap = capture(members);
      if (!best || drawn.cost < best.cost) best = { ...drawn, snap: baseSnap };

      // When topology is clean and only a label hits another line or box, a slight axis breath
      // often clears the label without forcing a wider sideways fold.
      if (
        drawn.flaws.crossings === 0 &&
        drawn.flaws.under === 0 &&
        (drawn.flaws.labelLines > 0 || drawn.flaws.labelBoxes > 0)
      ) {
        const cx = sum(members.map((node) => node.x)) / members.length;
        const cy = sum(members.map((node) => node.y)) / members.length;
        for (const [sx, sy] of [
          [1, 1.12],
          [1.12, 1],
        ] as const) {
          restore(members, baseSnap);
          for (const node of members) {
            node.x = cx + (node.x - cx) * sx;
            node.y = cy + (node.y - cy) * sy;
          }
          settle(members, settings.gap);
          const breathed = drawnCost(members, edges, entry, start.bands, settings);
          if (!best || breathed.cost < best.cost) best = { ...breathed, snap: capture(members) };
        }
        restore(members, baseSnap);
      }

      if (drawn.width <= settings.maxWidth) break;
    }
  }
  if (best) restore(members, best.snap);
}

function layoutLevel(
  sizes: readonly (Shaped & { id: string })[],
  links: readonly LevelLink[],
  settings: Settings,
): Point[] {
  const nodes: LevelNode[] = sizes.map((size, index) => {
    const halfW = size.width * 0.5;
    const halfH = size.height * 0.5;
    const inset = hexagonInset(size);
    return {
      index,
      id: size.id,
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
  for (const [order, link] of links.entries()) {
    const from = nodes[link.from];
    const to = nodes[link.to];
    if (!from || !to || from === to) continue;
    const edge: LevelEdge = {
      order,
      from,
      to,
      labelWidth: link.labelWidth,
      labelHeight: link.labelHeight,
      startArrow: link.startArrow,
      endArrow: link.endArrow,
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
    if (entry && members.length > 1) layoutPiece(members, entry, settings);
  }
  packComponents(components, primary, settings);
  return nodes.map((node) => ({ x: node.x, y: node.y }));
}

// ---------------------------------------------------------------------------------------------
// Groups, laid out from the innermost out, then flipped when that clears cross-boundary edges.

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
      startArrow: edge.startArrow,
      endArrow: edge.endArrow,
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

function placeTree(roots: readonly TreeNode[]): PlacedBox[] {
  const out: PlacedBox[] = [];
  const visit = (node: TreeNode, originX: number, originY: number) => {
    const x = originX + node.x;
    const y = originY + node.y;
    out.push({
      id: node.id,
      x,
      y,
      width: node.width,
      height: node.height,
      shape: node.shape,
      isGroup: node.group,
      parentId: node.parent?.id ?? null,
      ...(node.group && node.titleWidth > 0 && node.titleHeight > 0
        ? { title: { width: node.titleWidth, height: node.titleHeight } }
        : {}),
    });
    for (const child of node.children) visit(child, x, y);
  };
  for (const root of roots) visit(root, 0, 0);
  return out;
}

/**
 * Turns each group's contents over when doing so reduces cross-boundary crossings or edge
 * collisions on the complete drawing.
 */
function settleGroups(roots: readonly TreeNode[], edges: readonly OrganicEdgeInput[]): void {
  const groups: TreeNode[] = [];
  const collect = (node: TreeNode) => {
    if (node.group && node.children.length > 1) groups.push(node);
    node.children.forEach(collect);
  };
  roots.forEach(collect);
  if (groups.length === 0) return;
  const judge = () => {
    const boxes = placeTree(roots);
    const lines = drawEdges(boxes, edges, routeOrganicEdges(boxes, edges));
    const flaws = countFlaws(boxes, edges, lines, placeEdgeLabels(boxes, lines));
    return {
      wrong:
        flaws.crossings * CROSS_COST +
        (flaws.under + flaws.labelBoxes) * UNDER_COST +
        flaws.labelLines * LABEL_LINE_COST,
      length: sum(lines.map((line) => runningLengths(line.points).at(-1) ?? 0)) * LENGTH_COST,
    };
  };
  let best = judge();
  let tries = Math.max(6, Math.min(GROUP_TRIES, Math.floor(2500 / Math.max(1, edges.length))));
  const attempt = (nodes: readonly TreeNode[], move: () => void) => {
    if (best.wrong === 0 || tries <= 0) return;
    tries -= 1;
    const before = nodes.map(({ x, y }) => ({ x, y }));
    move();
    const now = judge();
    if (now.wrong < best.wrong || (now.wrong === best.wrong && now.length < best.length - 5)) {
      best = now;
      return;
    }
    nodes.forEach((node, at) => {
      const saved = before[at];
      if (saved) Object.assign(node, saved);
    });
  };
  for (let round = 0; round < 3; round++) {
    const start = best.wrong;
    for (const group of groups) {
      const all = group.children;
      const bounds = boundsOf(all);
      const across = bounds.left + bounds.right;
      const down = bounds.top + bounds.bottom;
      for (const [flipX, flipY] of [
        [true, false],
        [false, true],
        [true, true],
      ] as const) {
        attempt(all, () => {
          for (const child of all) {
            if (flipX) child.x = across - child.x;
            if (flipY) child.y = down - child.y;
          }
        });
      }
    }
    if (best.wrong === 0 || best.wrong === start) break;
  }
}

function toAbsolute(node: TreeNode, originX: number, originY: number): void {
  node.x += originX;
  node.y += originY;
  for (const child of node.children) toAbsolute(child, node.x, node.y);
}

function resolveSettings(options: OrganicOptions | undefined): Settings {
  return {
    gap: finitePositive(options?.gap, DEFAULT_GAP),
    edgeGap: finitePositive(options?.edgeGap, DEFAULT_EDGE_GAP),
    aspect: finitePositive(options?.targetAspect, DEFAULT_ASPECT),
    horizontal: /^\s*(?:LR|RL)\b/i.test(options?.direction ?? ""),
    maxWidth: finitePositive(options?.maxWidth, DEFAULT_MAX_WIDTH),
    squeeze: DEFAULT_SQUEEZE,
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
  settleGroups(roots, input.edges);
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
