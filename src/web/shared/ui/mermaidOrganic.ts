import type { InternalHelpers, LayoutData, LayoutLoaderDefinition, SVG } from "mermaid";
import {
  dockEdgePoints,
  type DrawnLine,
  layoutOrganic,
  type OrganicNodeInput,
  type Outline,
  placeEdgeLabels,
  type PlacedBox,
  type Point,
} from "../utils/organicLayout.ts";
import { flattenPath } from "../utils/svgPath.ts";
import { ORGANIC_LAYOUT } from "./mermaidPreload.ts";

type MermaidNode = LayoutData["nodes"][number];
type BoxNode = Extract<MermaidNode, { isGroup: false }>;
type MermaidEdge = LayoutData["edges"][number];
type NodeElement = Awaited<ReturnType<InternalHelpers["insertNode"]>>;

interface Measured {
  node: MermaidNode;
  element: NodeElement;
  width: number;
  height: number;
}

function bboxOf(element: unknown): { width: number; height: number } {
  const target = element as { getBBox?: () => DOMRect } | null;
  const box = target?.getBBox?.();
  return { width: box?.width ?? 0, height: box?.height ?? 0 };
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

const DECISION = /^(?:diamond|diam|decision|question)$/;
const DATA =
  /^(?:cyl|cylinder|db|database|h-cyl|das|horizontal-cylinder|lin-cyl|disk|lined-cylinder|datastore|data-store)$/;

function outlineOf(shape: string | undefined): Outline {
  if (shape === undefined) return "box";
  if (DECISION.test(shape)) return "diamond";
  if (/^(?:hexagon|hex|prepare)$/.test(shape)) return "hexagon";
  return /circ|ellipse/.test(shape) ? "ellipse" : "box";
}

/** What a box does in the flow, which picks its colour. */
export type DiagramRole = "entry" | "decision" | "data" | "terminal" | "step";

interface RoleNode {
  id: string;
  shape?: string | undefined;
  parentId?: string | undefined;
  isGroup?: boolean | undefined;
  cssStyles?: readonly string[] | undefined;
  cssCompiledStyles?: readonly string[] | undefined;
}

interface RoleEdge {
  start?: string | undefined;
  end?: string | undefined;
  arrowTypeStart?: string | undefined;
  arrowTypeEnd?: string | undefined;
}

function hasArrow(kind: string | undefined): boolean {
  return typeof kind === "string" && kind !== "" && kind !== "none";
}

/**
 * Names each box's role: authored decisions and stores by their shape, then boxes nothing leads
 * into as entries and boxes that lead nowhere as ends. An edge to or from a subgraph counts for
 * every box inside it. A box the author styled keeps the author's colours, so it gets no role.
 */
export function diagramRoles(
  nodes: readonly RoleNode[],
  edges: readonly RoleEdge[],
): Map<string, DiagramRole> {
  const children = new Map<string, RoleNode[]>();
  for (const node of nodes) {
    if (node.parentId === undefined) continue;
    children.set(node.parentId, [...(children.get(node.parentId) ?? []), node]);
  }
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const boxesIn = (id: string, seen = new Set<string>()): string[] => {
    const node = byId.get(id);
    if (!node || seen.has(id)) return [];
    seen.add(id);
    if (node.isGroup !== true) return [id];
    return (children.get(id) ?? []).flatMap((child) => boxesIn(child.id, seen));
  };
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  const addDir = (from: string, to: string) => {
    for (const id of boxesIn(from)) outgoing.set(id, (outgoing.get(id) ?? 0) + 1);
    for (const id of boxesIn(to)) incoming.set(id, (incoming.get(id) ?? 0) + 1);
  };
  for (const edge of edges) {
    if (edge.start === undefined || edge.end === undefined || edge.start === edge.end) continue;
    const startArrow = hasArrow(edge.arrowTypeStart);
    const endArrow = edge.arrowTypeEnd === undefined ? !startArrow : hasArrow(edge.arrowTypeEnd);
    // Bidirectional (<-->) and undirected (---) edges connect symmetrically, so neither end acts as an entry or terminal.
    if (startArrow === endArrow) {
      addDir(edge.start, edge.end);
      addDir(edge.end, edge.start);
    } else if (startArrow) {
      addDir(edge.end, edge.start);
    } else {
      addDir(edge.start, edge.end);
    }
  }
  const roles = new Map<string, DiagramRole>();
  for (const node of nodes) {
    if (node.isGroup === true) continue;
    const styles = [...(node.cssStyles ?? []), ...(node.cssCompiledStyles ?? [])];
    if (styles.some((style) => style.trim() !== "")) continue;
    const shape = node.shape ?? "";
    const into = incoming.get(node.id) ?? 0;
    const out = outgoing.get(node.id) ?? 0;
    if (DECISION.test(shape)) roles.set(node.id, "decision");
    else if (DATA.test(shape)) roles.set(node.id, "data");
    else if (into === 0 && out > 0) roles.set(node.id, "entry");
    else if (out === 0 && into > 0) roles.set(node.id, "terminal");
    else roles.set(node.id, "step");
  }
  return roles;
}

/** The branch an edge label answers, when it starts with the whole word "yes" or "no". */
export function branchOf(label: unknown): "yes" | "no" | null {
  if (typeof label !== "string") return null;
  const text = label.replace(/<[^>]*>/g, " ").trim();
  const match = /^(yes|no)(?=$|[\s,:;!?—–])(.*)/iu.exec(text);
  if (!match) return null;
  const rest = match[2] ?? "";
  if (/^\s*\/\s*(?:yes|no)\b/iu.test(rest)) return null;
  const word = match[1]?.toLowerCase();
  return word === "yes" || word === "no" ? word : null;
}

const PORT_GAP = 14;

export interface PortSpec {
  nodeId: string;
  box: Pick<PlacedBox, "x" | "y" | "width" | "height" | "shape">;
  isCylinder?: boolean | undefined;
  hit: Point;
  /** Nearby curve point used to sort ports along a face in non-crossing order. */
  guide: Point;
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

/** The box shape and padding drawn for a node: decisions as compact hexagons, steps rounded. */
function shaped(raw: BoxNode, wrappingWidth: number | undefined): BoxNode {
  const node: BoxNode = { ...raw };
  if (DECISION.test(raw.shape ?? "")) {
    // A hexagon splits its padding between top and bottom, so this matches a step box's height.
    node.shape = "hexagon";
    node.padding = 10;
  }
  if (node.shape === "squareRect") {
    node.labelPaddingX = 9;
    node.rx = 4;
    node.ry = 4;
  }
  if (wrappingWidth !== undefined) node.wrappingWidth = wrappingWidth;
  return node;
}

/**
 * A label that wraps fills the full wrapping width, which leaves air beside lines that end short.
 * This is the width of its widest line when that is narrower, or null for a label that fits.
 */
function widestWrappedLine(element: Element | null): number | null {
  const div = element?.querySelector(".label foreignObject > div");
  if (!(div instanceof HTMLElement)) return null;
  const lines: { top: number; bottom: number; left: number; right: number }[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    range.selectNodeContents(text);
    for (const rect of range.getClientRects()) {
      if (rect.width < 0.5) continue;
      // Glyph boxes run taller than a tight line, so neighbouring lines overlap a little.
      const middle = (rect.top + rect.bottom) / 2;
      const line = lines.find(
        (item) => Math.abs(middle - (item.top + item.bottom) / 2) < rect.height / 2,
      );
      if (line) {
        line.left = Math.min(line.left, rect.left);
        line.right = Math.max(line.right, rect.right);
      } else {
        lines.push({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right });
      }
    }
  }
  if (lines.length < 2) return null;
  const widest = Math.max(...lines.map((line) => line.right - line.left));
  return widest < div.getBoundingClientRect().width - 1 ? widest : null;
}

function depthOf(node: MermaidNode, byId: ReadonlyMap<string, MermaidNode>): number {
  let depth = 0;
  const seen = new Set<string>();
  for (let parent = node.parentId; parent !== undefined && !seen.has(parent); depth++) {
    seen.add(parent);
    parent = byId.get(parent)?.parentId;
  }
  return depth;
}

let renderAttempts = 0;

/**
 * Draws a flowchart with `layoutOrganic`. Shapes, labels and clusters are measured in the real
 * SVG first so the layout reserves their exact size, then placed with Mermaid's own helpers.
 */
async function render(data: LayoutData, svg: SVG, helpers: InternalHelpers): Promise<void> {
  renderAttempts += 1;
  const root = svg.select("g");
  helpers.insertMarkers(root, data.markers, data.type, data.diagramId);
  // Labels go last so a neighbouring box never covers one.
  const clusters = root.insert("g").attr("class", "clusters");
  const edgePaths = root.insert("g").attr("class", "edgePaths");
  const nodesLayer = root.insert("g").attr("class", "nodes");
  const edgeLabels = root.insert("g").attr("class", "edgeLabels");
  const direction = typeof data.direction === "string" ? data.direction : "TB";

  const roles = diagramRoles(data.nodes, data.edges);
  const boxNodes = data.nodes.filter((raw): raw is BoxNode => !raw.isGroup);
  const groupNodes = data.nodes.filter((raw) => raw.isGroup);

  const drawNode = async (raw: BoxNode, wrappingWidth?: number) => {
    const node = shaped(raw, wrappingWidth);
    const element = await helpers.insertNode(nodesLayer, node, {
      config: data.config,
      dir: direction,
    });
    return { raw, node, element };
  };

  // Pass 1 (writes + batched fastdom reads): insert all nodes and edge labels concurrently so
  // Mermaid's microtask fastdom measures every label together before we read DOM boxes.
  const [initialDrawn, edgeElements] = await Promise.all([
    Promise.all(boxNodes.map((raw) => drawNode(raw))),
    Promise.all(data.edges.map((edge) => helpers.insertEdgeLabel(edgeLabels, edge))),
  ]);

  // Cluster probes measure synchronously inside Mermaid's rect helper; hold scratch removal until
  // after Pass 1's read sweep so probes do not invalidate layout mid-read.
  const titles = new Map<string, { width: number; height: number }>();
  const titleWrap = data.config?.flowchart?.wrappingWidth ?? 200;
  const clusterScratches: { remove: () => unknown }[] = [];
  for (const raw of groupNodes) {
    if (!hasText(raw.label)) {
      titles.set(raw.id, { width: 0, height: 0 });
      continue;
    }
    const scratch = clusters.insert("g");
    clusterScratches.push(scratch);
    const probe = { ...raw, x: 0, y: 0, width: titleWrap, height: 1 };
    const drawn = (await helpers.insertCluster(scratch, probe)) as {
      labelBBox?: { width: number; height: number };
    } | null;
    titles.set(raw.id, {
      width: drawn?.labelBBox?.width ?? 0,
      height: drawn?.labelBBox?.height ?? 0,
    });
  }

  // Batched read pass 1: measure wrapped widths and bboxes for all non-rewrapped nodes and labeled
  // edges with zero DOM writes interleaved between reads.
  const measured = new Map<string, Measured>();
  const wrapped: { raw: BoxNode; element: NodeElement; widest: number }[] = [];
  for (const { raw, node, element } of initialDrawn) {
    const domNode = element.node();
    const widest = widestWrappedLine(domNode);
    if (widest !== null) {
      wrapped.push({ raw, element, widest });
    } else {
      measured.set(node.id, { node, element, ...bboxOf(domNode) });
    }
  }

  const labels = new Map<MermaidEdge, { width: number; height: number }>();
  for (let i = 0; i < data.edges.length; i += 1) {
    const edge = data.edges[i];
    const element = edgeElements[i];
    if (!edge || !element) continue;
    if (hasText(edge.label)) {
      const box = bboxOf(element);
      labels.set(edge, {
        width: box.width || (edge.width ?? 0),
        height: box.height || (edge.height ?? 0),
      });
    } else {
      labels.set(edge, { width: 0, height: 0 });
    }
  }

  // Pass 2 (writes + batched read): clean up cluster probes and re-insert only wrapped nodes at
  // their widest line's width so Mermaid measures them in one second batch.
  for (const scratch of clusterScratches) scratch.remove();
  if (wrapped.length > 0) {
    for (const item of wrapped) item.element.remove();
    const redrawn = await Promise.all(
      wrapped.map(({ raw, widest }) => drawNode(raw, Math.ceil(widest) + 1)),
    );
    for (const { node, element } of redrawn) {
      measured.set(node.id, { node, element, ...bboxOf(element.node()) });
    }
  }

  // Stamp style attributes after all layout reads so CSS role/branch selectors never dirty layout
  // between measurement calls.
  for (const { node, element } of measured.values()) {
    const role = roles.get(node.id);
    if (role) element.attr("data-diagram-role", role);
  }
  for (let i = 0; i < data.edges.length; i += 1) {
    const edge = data.edges[i];
    const element = edgeElements[i];
    if (!edge || !element) continue;
    const branch = branchOf(edge.label);
    if (branch) element.closest("g.edgeLabel")?.setAttribute("data-branch", branch);
  }

  const inputs: OrganicNodeInput[] = data.nodes.map((node) => {
    const size = measured.get(node.id);
    const title = titles.get(node.id);
    return {
      id: node.id,
      width: size?.width ?? 1,
      height: size?.height ?? 1,
      shape: node.isGroup ? "box" : outlineOf(size?.node.shape ?? node.shape),
      parentId: node.parentId,
      isGroup: node.isGroup,
      titleWidth: title?.width,
      titleHeight: title?.height,
    };
  });
  const edgeKeys = new Map(data.edges.map((edge, at) => [`${at}`, edge]));
  const startArrowOf = (edge: MermaidEdge) => hasArrow(edge.arrowTypeStart);
  const endArrowOf = (edge: MermaidEdge) =>
    edge.arrowTypeEnd === undefined ? true : hasArrow(edge.arrowTypeEnd);
  const layout = layoutOrganic({
    nodes: inputs,
    edges: [...edgeKeys].map(([key, edge]) => ({
      id: key,
      source: edge.start ?? "",
      target: edge.end ?? "",
      labelWidth: labels.get(edge)?.width,
      labelHeight: labels.get(edge)?.height,
      startArrow: startArrowOf(edge),
      endArrow: endArrowOf(edge),
    })),
    options: { direction },
  });

  const placed = new Map(layout.nodes.map((box) => [box.id, box]));
  const ends = new Map<string, MermaidNode>();
  const byId = new Map(data.nodes.map((node) => [node.id, node]));
  const groups = data.nodes
    .filter((node) => node.isGroup)
    .sort((a, b) => depthOf(a, byId) - depthOf(b, byId));
  for (const raw of groups) {
    const box = placed.get(raw.id);
    if (!box) continue;
    const cluster = { ...raw, x: box.x, y: box.y, width: box.width, height: box.height };
    await helpers.insertCluster(clusters, cluster);
    ends.set(raw.id, cluster);
  }
  for (const { node, element } of measured.values()) {
    const box = placed.get(node.id);
    if (!box) continue;
    node.x = box.x;
    node.y = box.y;
    element.attr("transform", `translate(${box.x}, ${box.y})`);
    ends.set(node.id, node);
  }

  interface PreparedEdge {
    edge: MermaidEdge;
    start: MermaidNode;
    end: MermaidNode;
    route: (typeof layout.edges)[number];
    startBox?: PlacedBox | undefined;
    endBox?: PlacedBox | undefined;
    canDock: boolean;
    startPortIndex?: number | undefined;
    endPortIndex?: number | undefined;
  }
  const ports: PortSpec[] = [];
  const prepared: PreparedEdge[] = [];
  for (const route of layout.edges) {
    const edge = edgeKeys.get(route.id);
    const start = edge?.start === undefined ? undefined : ends.get(edge.start);
    const end = edge?.end === undefined ? undefined : ends.get(edge.end);
    if (!edge || !start || !end) continue;
    const startBox = placed.get(edge.start ?? "");
    const endBox = placed.get(edge.end ?? "");
    const startIntersect = (start as { intersect?: (p: Point) => Point }).intersect;
    const endIntersect = (end as { intersect?: (p: Point) => Point }).intersect;
    const clusterEdge = edge as { toCluster?: string; fromCluster?: string };
    const inner = route.points.slice(1, -1);
    const firstInner = inner[0];
    const lastInner = inner.at(-1);
    const canDock =
      edge.start !== edge.end &&
      !clusterEdge.toCluster &&
      !clusterEdge.fromCluster &&
      startBox !== undefined &&
      endBox !== undefined &&
      firstInner !== undefined &&
      lastInner !== undefined &&
      typeof startIntersect === "function" &&
      typeof endIntersect === "function";
    let startPortIndex: number | undefined;
    let endPortIndex: number | undefined;
    if (canDock) {
      startPortIndex = ports.length;
      ports.push({
        nodeId: edge.start ?? "",
        box: startBox,
        isCylinder: DATA.test((start as { shape?: string }).shape ?? ""),
        hit: startIntersect.call(start, firstInner),
        guide: { x: endBox.x, y: endBox.y },
      });
      endPortIndex = ports.length;
      ports.push({
        nodeId: edge.end ?? "",
        box: endBox,
        isCylinder: DATA.test((end as { shape?: string }).shape ?? ""),
        hit: endIntersect.call(end, lastInner),
        guide: { x: startBox.x, y: startBox.y },
      });
    }
    prepared.push({
      edge,
      start,
      end,
      route,
      startBox,
      endBox,
      canDock,
      startPortIndex,
      endPortIndex,
    });
  }
  const spread = spreadPorts(ports);

  const paths = edgePaths.node();
  const drawnEdges: { drawn: MermaidEdge & Point; key: string }[] = [];
  const lines: DrawnLine[] = [];
  for (const item of prepared) {
    const { edge, start, end, route, startBox, endBox, canDock, startPortIndex, endPortIndex } =
      item;
    const startHit = startPortIndex === undefined ? undefined : spread[startPortIndex];
    const endHit = endPortIndex === undefined ? undefined : spread[endPortIndex];
    const points =
      canDock && startBox && endBox && startHit && endHit
        ? dockEdgePoints(
            route.points,
            startBox,
            endBox,
            startHit,
            endHit,
            startArrowOf(edge),
            endArrowOf(edge),
          )
        : route.points;
    const drawn = { ...edge, points, x: route.label.x, y: route.label.y };
    const before = paths?.childElementCount ?? 0;
    helpers.insertEdge(edgePaths, drawn, new Map(), data.type, start, end, data.diagramId, canDock);
    const path = [...(paths?.children ?? [])]
      .slice(before)
      .find((element) => element.tagName.toLowerCase() === "path");
    const line = flattenPath(path?.getAttribute("d") ?? "");
    drawnEdges.push({ drawn, key: route.id });
    lines.push({
      id: route.id,
      points: line,
      startArrow: startArrowOf(edge),
      endArrow: endArrowOf(edge),
      labelWidth: labels.get(edge)?.width,
      labelHeight: labels.get(edge)?.height,
      // A self loop's label sits beside the loop, where its route put it.
      fixed: edge.start === edge.end || line.length < 2 ? route.label : undefined,
    });
  }
  // Labels go on the lines as Mermaid drew them, after docking reshaped each one's ends.
  const spots = placeEdgeLabels(layout.nodes, lines);
  for (const { drawn, key } of drawnEdges) {
    const spot = spots.get(key);
    if (spot) {
      drawn.x = spot.x;
      drawn.y = spot.y;
    }
    // Empty paths keep Mermaid from moving the label off the spot chosen to clear every box.
    helpers.positionEdgeLabel(drawn, {});
  }
}

const loader: LayoutLoaderDefinition = {
  name: ORGANIC_LAYOUT,
  loader: () => Promise.resolve({ render }),
};

let registered = false;

/** Adds the organic layout to Mermaid once, however many diagrams render. */
export function registerOrganicLayout(mermaid: {
  registerLayoutLoaders: (loaders: LayoutLoaderDefinition[]) => void;
}): void {
  if (registered) return;
  mermaid.registerLayoutLoaders([loader]);
  registered = true;
}

/** Count of organic layout renders started, so `mermaidRender` distinguishes layout errors from parse errors. */
export function organicRenderAttempts(): number {
  return renderAttempts;
}
