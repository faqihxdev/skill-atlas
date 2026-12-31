/**
 * Rank ordering, ribbon-folded seed layouts, stress/lane relaxation and footprint component
 * packing for one level of the organic flowchart layout.
 */

import {
  boundsOf,
  grown,
  LABEL_MARGIN,
  polylineBounds,
  rectAround,
  segmentHitsRect,
  segmentsCross,
  shapeCost,
  sum,
  union,
  type Outline,
  type Rect,
  type Settings,
} from "./organicGeometry.ts";

/** Pairs further apart than this many hops feel no stress, so folded chains stay folded. */
const STRESS_HOPS = 3;
export const SWEEPS = 180;
/** Squared relative node move below which relaxation stops once held for two sweeps. */
const RELAX_STOP_SQ = 0.01;
const RELAX_STABLE_SWEEPS = 2;
const FOLD_COST = 0.12;
const FLOW_WEIGHT = 0.5;
/** Share of two boxes' half-extents by which a successor should sit past its predecessor. */
const FLOW_SEPARATION = 0.5;
const ENTRY_WEIGHT = 1.5;
const ASPECT_WEIGHT = 0.02;
/** Extra length per edge beyond five at a pair's two ends. */
const HUB_ROOM = 5;
/** Share of a lane's overlap removed per sweep. */
const LANE_PUSH = 0.5;
/** Minimum lane push (px) that keeps lane-only passes running after relaxation. */
const LANE_STOP_PUSH = 0.01;
/** Lane-only passes after relaxation, so stress cannot drag a box back onto an edge. */
const LANE_PASSES = 30;
/** Clear space between a label and another edge's straight run during relaxation. */
const LABEL_LANE = 5;
/** Folds tried per rank order. */
const FOLDS_TRIED = 5;
/** Clear space between disconnected pieces, in box gaps. */
const PIECE_GAP = 1.6;

export const CROSS_COST = 1000;
export const UNDER_COST = 2500;
export const LABEL_LINE_COST = 700;
export const LENGTH_COST = 0.12;
export const ENTRY_COST = 1;

export interface LevelLink {
  from: number;
  to: number;
  labelWidth: number;
  labelHeight: number;
  startArrow?: boolean | undefined;
  endArrow?: boolean | undefined;
}

export interface LevelNode {
  index: number;
  id: string;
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

export interface LevelEdge {
  /** Its place in the source, which the router follows. */
  order: number;
  from: LevelNode;
  to: LevelNode;
  labelWidth: number;
  labelHeight: number;
  startArrow?: boolean | undefined;
  endArrow?: boolean | undefined;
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

export interface Seed {
  bands: number;
  place: () => void;
}

const labelled = (edge: { labelWidth: number; labelHeight: number }): boolean =>
  edge.labelWidth > 0 && edge.labelHeight > 0;

/** Marks the edges that close a cycle, walking from the sources first, and returns visit order. */
export function markBackEdges(nodes: readonly LevelNode[]): LevelNode[] {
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
export function assignRanks(nodes: readonly LevelNode[], primary: LevelNode | undefined): void {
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

export function neighboursOf(node: LevelNode): LevelNode[] {
  return [
    ...new Set([...node.out.map((edge) => edge.to), ...node.in.map((edge) => edge.from)]),
  ].filter((other) => other !== node);
}

export function splitComponents(visited: readonly LevelNode[]): LevelNode[][] {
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

/** Repeatable pseudo-random numbers, so shuffled restarts give every run the same layout. */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** A place in a rank: a node, or a placeholder for an edge crossing that rank. */
interface Slot {
  node: LevelNode | null;
  up: Slot[];
  down: Slot[];
  at: number;
}

/** Ranks as slots, with every edge longer than one rank given a placeholder in each passed rank. */
function buildLayers(members: readonly LevelNode[]): Slot[][] {
  const lowest = Math.min(...members.map((node) => node.rank));
  const highest = Math.max(...members.map((node) => node.rank));
  const layers: Slot[][] = Array.from({ length: highest - lowest + 1 }, () => []);
  const slotOf = new Map<LevelNode, Slot>();
  const add = (rank: number, node: LevelNode | null): Slot => {
    const slot: Slot = { node, up: [], down: [], at: 0 };
    layers[rank - lowest]?.push(slot);
    return slot;
  };
  for (const node of members) slotOf.set(node, add(node.rank, node));
  const joined = new Set<string>();
  for (const node of members) {
    for (const edge of node.out) {
      const [low, high] =
        edge.from.rank < edge.to.rank ? [edge.from, edge.to] : [edge.to, edge.from];
      const key = `${low.index}:${high.index}`;
      if (low.rank === high.rank || joined.has(key)) continue;
      joined.add(key);
      let above = slotOf.get(low);
      for (let rank = low.rank + 1; rank <= high.rank && above; rank++) {
        const below: Slot | undefined = rank === high.rank ? slotOf.get(high) : add(rank, null);
        if (!below) break;
        above.down.push(below);
        below.up.push(above);
        above = below;
      }
    }
  }
  return layers;
}

function numberLayer(layer: readonly Slot[]): void {
  layer.forEach((slot, at) => {
    slot.at = at;
  });
}

function pairCrossings(left: readonly Slot[], right: readonly Slot[]): number {
  let count = 0;
  for (const a of left) for (const b of right) if (a.at > b.at) count += 1;
  return count;
}

function layerCrossings(layers: readonly (readonly Slot[])[]): number {
  let count = 0;
  for (const layer of layers) {
    for (let i = 0; i < layer.length; i++) {
      for (let j = i + 1; j < layer.length; j++) {
        const a = layer[i];
        const b = layer[j];
        if (a && b) count += pairCrossings(a.down, b.down);
      }
    }
  }
  return count;
}

/** Barycentre sweeps with neighbour swaps, keeping the best order seen. */
function optimiseOrder(layers: Slot[][]): { crossings: number; bend: number; order: Slot[][] } {
  layers.forEach(numberLayer);
  const bendOf = () => {
    let bend = 0;
    layers.forEach((layer, layerIndex) => {
      const middle = (layer.length - 1) / 2;
      const next = layers[layerIndex + 1];
      const nextMiddle = ((next?.length ?? 1) - 1) / 2;
      for (const slot of layer) {
        for (const other of slot.down) {
          bend += Math.abs(slot.at - middle - (other.at - nextMiddle));
        }
      }
    });
    return bend;
  };
  let best = {
    crossings: layerCrossings(layers),
    bend: bendOf(),
    order: layers.map((layer) => [...layer]),
  };
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0;
    for (const layer of down ? layers : [...layers].reverse()) {
      const keyed = layer.map((slot) => {
        const across = down ? slot.up : slot.down;
        const key =
          across.length > 0 ? sum(across.map((other) => other.at)) / across.length : slot.at;
        return { slot, key };
      });
      keyed.sort((a, b) => a.key - b.key || a.slot.at - b.slot.at);
      keyed.forEach(({ slot }, at) => {
        layer[at] = slot;
        slot.at = at;
      });
    }
    for (let improved = true, pass = 0; improved && pass < 6; pass++) {
      improved = false;
      for (const layer of layers) {
        for (let at = 0; at + 1 < layer.length; at++) {
          const a = layer[at];
          const b = layer[at + 1];
          if (!a || !b) continue;
          const now = pairCrossings(a.up, b.up) + pairCrossings(a.down, b.down);
          const then = pairCrossings(b.up, a.up) + pairCrossings(b.down, a.down);
          if (then >= now) continue;
          layer[at] = b;
          layer[at + 1] = a;
          b.at = at;
          a.at = at + 1;
          improved = true;
        }
      }
    }
    const crossings = layerCrossings(layers);
    const bend = bendOf();
    if (crossings < best.crossings || (crossings === best.crossings && bend < best.bend - 1e-9)) {
      best = { crossings, bend, order: layers.map((layer) => [...layer]) };
    }
  }
  return best;
}

/** Up to `limit` different orders of the ranks with the fewest crossings found. */
function bestOrders(members: readonly LevelNode[], limit: number): Slot[][][] {
  const layers = buildLayers(members);
  const found: { crossings: number; bend: number; order: Slot[][]; key: string }[] = [];
  const next = sequence(members.length * 31 + 7);
  const restarts = members.length > 32 ? 3 : 8;
  for (let start = 0; start < restarts; start++) {
    for (const layer of layers) {
      if (start === 1) layer.reverse();
      else if (start > 1) {
        for (let at = layer.length - 1; at > 0; at--) {
          const other = Math.floor(next() * (at + 1));
          const a = layer[at];
          const b = layer[other];
          if (a && b) {
            layer[at] = b;
            layer[other] = a;
          }
        }
      }
    }
    const result = optimiseOrder(layers);
    const spell = (order: Slot[][]) =>
      order.map((layer) => layer.map((slot) => slot.node?.index ?? "-").join()).join("|");
    const forward = spell(result.order);
    const backward = spell(result.order.map((layer) => [...layer].reverse()));
    const key = forward < backward ? forward : backward;
    if (!found.some((item) => item.key === key)) found.push({ ...result, key });
  }
  found.sort((a, b) => a.crossings - b.crossings || a.bend - b.bend);
  const least = found[0]?.crossings ?? 0;
  return found
    .filter((item) => item.crossings <= least + 1)
    .slice(0, limit)
    .map((item) => item.order);
}

interface Fold {
  bands: number[][];
  cost: number;
}

/**
 * Cuts the ranks into `count` bands, balancing even band lengths against avoiding cuts through
 * wide parallel branches (weighted by independent strands crossing each cut).
 */
function cutBands(
  thickness: readonly number[],
  after: readonly number[],
  cutPressure: readonly number[],
  count: number,
  cutWeight: number,
): number[][] {
  const ranks = thickness.length;
  const start = [0];
  thickness.forEach((size, rank) => start.push((start[rank] ?? 0) + size + (after[rank] ?? 0)));
  const length = (from: number, to: number) =>
    (start[to] ?? 0) - (start[from] ?? 0) - (after[to - 1] ?? 0);
  const ideal = Math.max(1, length(0, ranks) / count);
  const best: { cost: number; from: number }[][] = [];
  for (let band = 0; band <= count; band++) {
    best.push(
      Array.from({ length: ranks + 1 }, () => ({ cost: Number.POSITIVE_INFINITY, from: 0 })),
    );
  }
  const origin = best[0]?.[0];
  if (origin) origin.cost = 0;
  for (let band = 1; band <= count; band++) {
    for (let to = band; to <= ranks; to++) {
      const slot = best[band]?.[to];
      if (!slot) continue;
      for (let from = band - 1; from < to; from++) {
        const before = best[band - 1]?.[from]?.cost ?? Number.POSITIVE_INFINITY;
        if (!Number.isFinite(before)) continue;
        const cut = from > 0 ? cutWeight * (cutPressure[from - 1] ?? 0) : 0;
        const cost = before + ((length(from, to) - ideal) / ideal) ** 2 + cut;
        if (cost < slot.cost - 1e-12) {
          slot.cost = cost;
          slot.from = from;
        }
      }
    }
  }
  const bands: number[][] = [];
  for (let band = count, to = ranks; band > 0; band--) {
    const from = best[band]?.[to]?.from ?? 0;
    bands.unshift(Array.from({ length: to - from }, (_, at) => from + at));
    to = from;
  }
  return bands;
}

/**
 * Starting positions to try. Ranks run along the flow and fold into a ribbon of bands. A ribbon
 * that turns back keeps its outer edge outside, so every other band reads its ranks in reverse:
 * an order with no crossings stays free of them however often it folds.
 */
export function seedLayouts(
  members: readonly LevelNode[],
  settings: Settings,
  orders: number,
): Seed[] {
  const { horizontal, gap, edgeGap } = settings;
  const along = (node: LevelNode) => (horizontal ? node.width : node.height);
  const across = (slot: Slot) =>
    slot.node ? (horizontal ? slot.node.height : slot.node.width) : gap * 0.5;
  const seeds: Seed[] = [];
  const allEdges = members.flatMap((node) => node.out);
  const lowest = Math.min(...members.map((node) => node.rank));

  for (const layers of bestOrders(members, orders)) {
    const nodesOf = layers.map((layer) => layer.flatMap((slot) => (slot.node ? [slot.node] : [])));
    const thickness = nodesOf.map((layer) => Math.max(...layer.map(along)));
    const breadth = layers.map((layer) => sum(layer.map(across)) + gap * (layer.length - 1));
    // Measure both total cut edges and independent strands (min distinct sources/targets) at each boundary.
    const cutPressure = layers.map((_, boundary) => {
      const k = boundary + 1;
      let count = 0;
      const srcs = new Set<LevelNode>();
      const tgts = new Set<LevelNode>();
      for (const edge of allEdges) {
        const ra = edge.from.rank - lowest;
        const rb = edge.to.rank - lowest;
        if (ra < k !== rb < k) {
          count += 1;
          srcs.add(edge.from);
          tgts.add(edge.to);
        }
      }
      if (count <= 1) return 0;
      const strands = Math.min(srcs.size, tgts.size);
      return (count - 1) * 0.6 + (strands - 1) * 1.4;
    });
    const after = nodesOf.map((layer) => {
      let room = edgeGap;
      for (const node of layer) {
        for (const edge of node.out) {
          if (edge.back || !labelled(edge)) continue;
          const label = horizontal ? edge.labelWidth : edge.labelHeight;
          room = Math.max(room, label + LABEL_MARGIN * 2);
        }
      }
      return room;
    });
    const bandGap = edgeGap + 18;
    const bandLength = (band: number[]) =>
      sum(band.map((rank) => thickness[rank] ?? 0)) +
      sum(band.slice(0, -1).map((rank) => after[rank] ?? 0));
    const bandBreadth = (band: number[]) => Math.max(...band.map((rank) => breadth[rank] ?? 0));

    const folds: Fold[] = [];
    for (let count = 1; count <= Math.min(layers.length, 8); count++) {
      for (const weight of count === 1 ? [0] : [0, 0.35]) {
        const bands = cutBands(thickness, after, cutPressure, count, weight);
        const spelled = JSON.stringify(bands);
        if (folds.some((fold) => JSON.stringify(fold.bands) === spelled)) continue;
        const length = Math.max(...bands.map(bandLength));
        const spread = sum(bands.map(bandBreadth)) + bandGap * (bands.length - 1);
        const cost =
          shapeCost(horizontal ? length : spread, horizontal ? spread : length, settings) +
          FOLD_COST * 100 * (count - 1);
        folds.push({ bands, cost });
      }
    }
    folds.sort((a, b) => a.cost - b.cost);
    const keepFolds = members.length > 32 ? 2 : FOLDS_TRIED;
    for (const fold of folds.slice(0, keepFolds)) {
      for (const flip of [false, true]) {
        const place = () => {
          let crossStart = 0;
          let flowStart = 0;
          fold.bands.forEach((band, bandIndex) => {
            const direction = bandIndex % 2 === 0 ? 1 : -1;
            const reversed = (bandIndex % 2 === 1) !== flip;
            const wide = bandBreadth(band);
            let cursor = flowStart;
            band.forEach((rank, at) => {
              const layer = layers[rank] ?? [];
              const size = thickness[rank] ?? 0;
              const centre = cursor + (direction * size) / 2;
              let offset = crossStart + (wide - (breadth[rank] ?? 0)) / 2;
              for (const slot of reversed ? [...layer].reverse() : layer) {
                const middle = offset + across(slot) / 2;
                offset += across(slot) + gap;
                const node = slot.node;
                if (!node) continue;
                node.x = horizontal ? centre : middle;
                node.y = horizontal ? middle : centre;
                node.band = bandIndex;
                node.flowX = horizontal ? direction : 0;
                node.flowY = horizontal ? 0 : direction;
              }
              cursor += direction * (size + (at < band.length - 1 ? (after[rank] ?? 0) : 0));
            });
            flowStart = cursor;
            crossStart += wide + bandGap;
          });
        };
        seeds.push({ bands: fold.bands.length, place });
      }
    }
  }
  return seeds;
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
export function buildPairs(members: readonly LevelNode[], settings: Settings): void {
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
export function settle(nodes: readonly LevelNode[], gap: number): void {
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

/**
 * Keeps each label, at the middle of its edge's visible run, off every other edge's straight line:
 * the line swings away about its far end and the labelled edge gives way the other way, so a
 * decision's branches fan out as far as their labels need.
 */
function clearLabelLanes(edges: readonly LevelEdge[]): boolean {
  let moved = false;
  for (const edge of edges) {
    if (!labelled(edge)) continue;
    const { from, to } = edge;
    for (const other of edges) {
      if (other === edge) continue;
      if ((other.from === from && other.to === to) || (other.from === to && other.to === from)) {
        continue;
      }
      const span = Math.hypot(to.x - from.x, to.y - from.y);
      if (span < 1e-6) continue;
      const ux = (to.x - from.x) / span;
      const uy = (to.y - from.y) / span;
      const start = reachLevel(from, Math.abs(ux), Math.abs(uy));
      const end = span - reachLevel(to, Math.abs(ux), Math.abs(uy));
      const middle = (start + end) / 2;
      const cx = from.x + ux * middle;
      const cy = from.y + uy * middle;
      const dx = other.to.x - other.from.x;
      const dy = other.to.y - other.from.y;
      const length = dx * dx + dy * dy;
      if (length < 1e-6) continue;
      const at = ((cx - other.from.x) * dx + (cy - other.from.y) * dy) / length;
      if (at <= 0.02 || at >= 0.98) continue;
      const invLen = 1 / Math.sqrt(length);
      const nx = -dy * invLen;
      const ny = dx * invLen;
      const signed = (cx - other.from.x) * nx + (cy - other.from.y) * ny;
      const need =
        (Math.abs(nx) * edge.labelWidth + Math.abs(ny) * edge.labelHeight) / 2 + LABEL_LANE;
      const short = need - Math.abs(signed);
      if (short <= 0) continue;
      const push = Math.min(12, short) * LANE_PUSH * 0.5 * (signed < 0 ? -1 : 1);
      if (Math.abs(push) > LANE_STOP_PUSH) moved = true;
      const share = middle / span;
      from.x += nx * push * (1 - share);
      from.y += ny * push * (1 - share);
      to.x += nx * push * share;
      to.y += ny * push * share;
      other.from.x -= nx * push * (1 - at);
      other.from.y -= ny * push * (1 - at);
      other.to.x -= nx * push * at;
      other.to.y -= ny * push * at;
    }
  }
  return moved;
}

export function relax(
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
      ASPECT_WEIGHT * (ratio > settings.aspect ? Math.min(4, ratio / settings.aspect) : 0.5) +
      settings.squeeze * Math.min(1, Math.max(0, (maxX - minX) / settings.maxWidth - 1));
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
    const labelsMoved = memberCount <= 60 && clearLabelLanes(edges);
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
    if (!lanesMoved && !labelsMoved && separated && maxMoveSq < RELAX_STOP_SQ) {
      stableSweeps += 1;
      if (stableSweeps >= RELAX_STABLE_SWEEPS) break;
    } else {
      stableSweeps = 0;
    }
  }
  for (let pass = 0; pass < lanePasses; pass++) {
    const lanesMoved = clearEdgeLanes(members, edges, settings.gap, maxHalfW, maxHalfH);
    const labelsMoved = memberCount <= 60 && clearLabelLanes(edges);
    const separated = separate(members, settings.gap, 1);
    if (!lanesMoved && !labelsMoved && separated) break;
  }
}

export function edgeLengthSum(edges: readonly LevelEdge[]): number {
  let total = 0;
  for (const edge of edges) total += Math.hypot(edge.to.x - edge.from.x, edge.to.y - edge.from.y);
  return total;
}

export function sharesEnd(a: LevelEdge, b: LevelEdge): boolean {
  return a.from === b.from || a.from === b.to || a.to === b.from || a.to === b.to;
}

/** Pairs of edges with no box in common whose straight lines cross. */
export function crossingPairs(edges: readonly LevelEdge[]): [LevelEdge, LevelEdge][] {
  const pairs: [LevelEdge, LevelEdge][] = [];
  edges.forEach((first, at) => {
    for (let other = at + 1; other < edges.length; other++) {
      const second = edges[other];
      if (!second || sharesEnd(first, second)) continue;
      if (segmentsCross(first.from, first.to, second.from, second.to)) pairs.push([first, second]);
    }
  });
  return pairs;
}

export function entryDrop(
  members: readonly LevelNode[],
  entry: LevelNode,
  settings: Settings,
  bands: number,
): number {
  let top = Number.POSITIVE_INFINITY;
  let left = Number.POSITIVE_INFINITY;
  for (const node of members) {
    if (node === entry) continue;
    top = Math.min(top, node.y - node.halfH);
    left = Math.min(left, node.x - node.halfW);
  }
  const down = Math.max(0, entry.y - entry.halfH - top);
  const right = Math.max(0, entry.x - entry.halfW - left);
  if (bands > 1) return down + right * 0.5;
  return settings.horizontal ? right + down * 0.25 : down + right * 0.25;
}

/** Judges centre positions by straight lines: far cheaper than routing, and close to it. */
export function roughCost(
  members: readonly LevelNode[],
  edges: readonly LevelEdge[],
  entry: LevelNode,
  bands: number,
  settings: Settings,
): { crossings: number; cost: number } {
  const crossings = crossingPairs(edges).length;
  let cost = crossings * CROSS_COST;
  let bounds = boundsOf(members);
  for (const edge of edges) {
    const { from, to } = edge;
    cost += Math.hypot(to.x - from.x, to.y - from.y) * LENGTH_COST;
    for (const node of members) {
      if (node === from || node === to) continue;
      const rect = rectAround(node.x, node.y, node.width, node.height, 1);
      if (segmentHitsRect(from, to, rect)) cost += UNDER_COST;
    }
    if (labelled(edge)) {
      bounds = union(
        bounds,
        rectAround((from.x + to.x) / 2, (from.y + to.y) / 2, edge.labelWidth, edge.labelHeight),
      );
    }
  }
  cost += shapeCost(bounds.right - bounds.left, bounds.bottom - bounds.top, settings);
  cost += entryDrop(members, entry, settings, bands) * ENTRY_COST;
  return { crossings, cost };
}

/** The boxes a component covers: its nodes, short rectangles along each edge, and its labels. */
function footprint(members: readonly LevelNode[]): Rect[] {
  const rects = members.map((node) => rectAround(node.x, node.y, node.width, node.height));
  for (const node of members) {
    for (const edge of node.out) {
      const { from, to } = edge;
      const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / 24));
      for (let at = 0; at < steps; at++) {
        const a = {
          x: from.x + ((to.x - from.x) * at) / steps,
          y: from.y + ((to.y - from.y) * at) / steps,
        };
        const b = {
          x: from.x + ((to.x - from.x) * (at + 1)) / steps,
          y: from.y + ((to.y - from.y) * (at + 1)) / steps,
        };
        rects.push(grown(polylineBounds([a, b]), 3));
      }
      if (labelled(edge)) {
        rects.push(
          rectAround((from.x + to.x) / 2, (from.y + to.y) / 2, edge.labelWidth, edge.labelHeight),
        );
      }
    }
  }
  return rects;
}

/**
 * Packs disconnected pieces by their actual box, edge and label footprints, keeping the primary
 * entry's component anchored at top-left and discouraging secondary pieces from competing beside
 * the entry row so exit chains tuck into lower pockets instead of floating above or beside start.
 */
export function packComponents(
  components: readonly LevelNode[][],
  primary: LevelNode | undefined,
  settings: Settings,
): void {
  if (components.length <= 1) return;
  const spacing = settings.gap * PIECE_GAP;
  const placed: Rect[] = [];
  let bounds: Rect | null = null;
  let primaryEntryBottom = Number.NEGATIVE_INFINITY;
  const areaOf = (members: readonly LevelNode[]) => {
    const box = boundsOf(members);
    return (box.right - box.left) * (box.bottom - box.top);
  };
  const [first, ...others] = components;
  const rest = others
    .map((members, at) => ({ members, at, area: areaOf(members) }))
    .sort((a, b) => b.area - a.area || a.at - b.at)
    .map((item) => item.members);

  for (const [pieceIndex, members] of (first ? [first, ...rest] : rest).entries()) {
    const rects = footprint(members);
    const own = rects.reduce((all, rect) => union(all, rect));
    let shift = { x: -own.left, y: -own.top };
    if (bounds) {
      const taken: Rect = bounds;
      const width = own.right - own.left;
      const height = own.bottom - own.top;
      const lefts = new Set([
        taken.left,
        taken.right - width,
        (taken.left + taken.right - width) / 2,
        taken.right + spacing,
      ]);
      const tops = new Set([
        taken.top,
        taken.bottom - height,
        (taken.top + taken.bottom - height) / 2,
        taken.bottom + spacing,
      ]);
      for (const rect of placed) {
        lefts
          .add(rect.right + spacing)
          .add(rect.left - spacing - width)
          .add(rect.left);
        tops
          .add(rect.bottom + spacing)
          .add(rect.top - spacing - height)
          .add(rect.top);
      }
      let best = Number.POSITIVE_INFINITY;
      for (const left of lefts) {
        if (left < taken.left - 1e-6) continue;
        for (const top of tops) {
          if (top < taken.top - 1e-6) continue;
          const all = union(taken, { left, top, right: left + width, bottom: top + height });
          // Gently prefer lower pockets over sharing the primary entry's top band when overall
          // compactness is comparable, without throwing away a clear empty top-right pocket.
          const entryBandPenalty =
            Number.isFinite(primaryEntryBottom) && top < primaryEntryBottom + settings.gap
              ? (primaryEntryBottom + settings.gap - top) * 0.25
              : 0;
          const cost =
            shapeCost(all.right - all.left, all.bottom - all.top, settings) +
            entryBandPenalty +
            (left - taken.left) * 0.02 +
            (top - taken.top) * 0.01;
          if (cost >= best - 1e-9) continue;
          const dx = left - own.left;
          const dy = top - own.top;
          const clear = rects.every((rect) =>
            placed.every(
              (other) =>
                rect.left + dx >= other.right + spacing - 1e-6 ||
                rect.right + dx <= other.left - spacing + 1e-6 ||
                rect.top + dy >= other.bottom + spacing - 1e-6 ||
                rect.bottom + dy <= other.top - spacing + 1e-6,
            ),
          );
          if (!clear) continue;
          best = cost;
          shift = { x: dx, y: dy };
        }
      }
    }
    for (const node of members) {
      node.x += shift.x;
      node.y += shift.y;
    }
    if (pieceIndex === 0) {
      const entryNode = primary && members.includes(primary) ? primary : members[0];
      if (entryNode) primaryEntryBottom = entryNode.y + entryNode.halfH;
    }
    for (const rect of rects) {
      const moved = {
        left: rect.left + shift.x,
        right: rect.right + shift.x,
        top: rect.top + shift.y,
        bottom: rect.bottom + shift.y,
      };
      placed.push(moved);
      bounds = bounds ? union(bounds, moved) : moved;
    }
  }
}
