import { describe, expect, it } from "vitest";
import { isFlowchart } from "../src/web/shared/ui/mermaidRender.ts";
import { flattenPath } from "../src/web/shared/utils/svgPath.ts";
import {
  layoutOrganic,
  placeEdgeLabels,
  routeOrganicEdges,
  type OrganicEdgeInput,
  type OrganicInput,
  type OrganicLayout,
  type OrganicNodeInput,
  type Outline,
  type PlacedBox,
  type Point,
} from "../src/web/shared/utils/organicLayout.ts";

const box = (id: string, width = 120, height = 40, parentId?: string): OrganicNodeInput => ({
  id,
  width,
  height,
  ...(parentId === undefined ? {} : { parentId }),
});

const group = (id: string, parentId?: string): OrganicNodeInput => ({
  id,
  width: 1,
  height: 1,
  isGroup: true,
  titleWidth: 60,
  titleHeight: 18,
  ...(parentId === undefined ? {} : { parentId }),
});

let edgeCount = 0;
const edge = (source: string, target: string, label?: [number, number]): OrganicEdgeInput => ({
  id: `e${(edgeCount += 1)}`,
  source,
  target,
  ...(label ? { labelWidth: label[0], labelHeight: label[1] } : {}),
});

const chain = (count: number, label?: [number, number]): OrganicEdgeInput[] =>
  Array.from({ length: count - 1 }, (_, at) => edge(`n${at}`, `n${at + 1}`, label));

const nodesNamed = (count: number): OrganicNodeInput[] =>
  Array.from({ length: count }, (_, at) => box(`n${at}`));

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const rectOf = (node: PlacedBox): Rect => ({
  left: node.x - node.width / 2,
  top: node.y - node.height / 2,
  right: node.x + node.width / 2,
  bottom: node.y + node.height / 2,
});

const overlap = (a: Rect, b: Rect) =>
  Math.min(a.right, b.right) > Math.max(a.left, b.left) &&
  Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);

function ancestors(layout: OrganicLayout, node: PlacedBox): Set<string> {
  const byId = new Map(layout.nodes.map((item) => [item.id, item]));
  const found = new Set<string>();
  for (let parent = node.parentId; parent !== null; parent = byId.get(parent)?.parentId ?? null) {
    found.add(parent);
  }
  return found;
}

/** Pairs of boxes that overlap although neither holds the other. */
function overlaps(layout: OrganicLayout): string[] {
  const found: string[] = [];
  layout.nodes.forEach((a, at) => {
    for (const b of layout.nodes.slice(at + 1)) {
      if (ancestors(layout, a).has(b.id) || ancestors(layout, b).has(a.id)) continue;
      if (overlap(rectOf(a), rectOf(b))) found.push(`${a.id}/${b.id}`);
    }
  });
  return found;
}

function finite(layout: OrganicLayout): boolean {
  const values = [
    ...layout.nodes.flatMap((node) => [node.x, node.y, node.width, node.height]),
    ...layout.edges.flatMap((item) => [
      ...item.points.flatMap((point) => [point.x, point.y]),
      item.label.x,
      item.label.y,
    ]),
  ];
  return values.every(Number.isFinite);
}

function hitsRect(p: Point, q: Point, rect: Rect): boolean {
  for (let step = 0; step <= 40; step++) {
    const x = p.x + ((q.x - p.x) * step) / 40;
    const y = p.y + ((q.y - p.y) * step) / 40;
    if (x > rect.left && x < rect.right && y > rect.top && y < rect.bottom) return true;
  }
  return false;
}

const node = (layout: OrganicLayout, id: string): PlacedBox => {
  const found = layout.nodes.find((item) => item.id === id);
  if (!found) throw new Error(`No node ${id}`);
  return found;
};

const shapes: [string, OrganicInput][] = [
  ["a chain", { nodes: nodesNamed(8), edges: chain(8) }],
  [
    "a tree",
    {
      nodes: nodesNamed(10),
      edges: [1, 2, 3, 4, 5, 6, 7, 8, 9].map((at) =>
        edge(`n${Math.floor((at - 1) / 3)}`, `n${at}`),
      ),
    },
  ],
  [
    "a dense cyclic graph",
    {
      nodes: nodesNamed(9),
      edges: [
        ...chain(9, [40, 16]),
        edge("n8", "n0"),
        edge("n4", "n1", [60, 16]),
        edge("n6", "n2"),
        edge("n3", "n7"),
        edge("n7", "n3"),
        edge("n5", "n5", [30, 16]),
      ],
    },
  ],
  [
    "a large diamond",
    {
      nodes: [box("top"), ...nodesNamed(12), box("bottom", 160, 90)],
      edges: Array.from({ length: 12 }, (_, at) => [
        edge("top", `n${at}`),
        edge(`n${at}`, "bottom"),
      ]).flat(),
    },
  ],
  [
    "disconnected pieces",
    {
      nodes: [...nodesNamed(6), box("lone", 90, 30), box("other", 200, 80)],
      edges: [edge("n0", "n1"), edge("n1", "n2"), edge("n3", "n4"), edge("n4", "n5")],
    },
  ],
  [
    "a wide horizontal flow",
    {
      nodes: nodesNamed(7),
      edges: [...chain(7, [70, 18]), edge("n2", "n5", [50, 18])],
      options: { direction: "LR" },
    },
  ],
];

const real = (
  nodes: [id: string, width: number, height: number, shape?: Outline][],
  edges: [source: string, target: string, labelWidth?: number][],
  direction = "TB",
): OrganicInput => ({
  nodes: nodes.map(([id, width, height, shape]) => ({ id, width, height, shape })),
  edges: edges.map(([source, target, labelWidth]) =>
    edge(source, target, labelWidth === undefined ? undefined : [labelWidth, 17]),
  ),
  options: { direction },
});

// Measured from the owner's own skill diagrams, where boxes crowd each other's lines.
const crowded: [string, OrganicInput][] = [
  [
    "a review flow",
    real(
      [
        ["O", 52, 21],
        ["Z", 98, 25, "hexagon"],
        ["DI", 121, 73],
        ["G", 124, 73],
        ["T", 128, 42],
        ["Q", 117, 40, "hexagon"],
        ["A", 117, 42],
        ["AO", 93, 42],
        ["F", 126, 42],
        ["W", 105, 42],
        ["D", 132, 42],
        ["GR", 140, 56, "hexagon"],
        ["M", 58, 27],
        ["C", 118, 42],
        ["S", 105, 36],
        ["K", 119, 58],
      ],
      [
        ["O", "Z", 36],
        ["Z", "DI", 16],
        ["Z", "G", 93],
        ["G", "T"],
        ["T", "Q", 42],
        ["Q", "A", 16],
        ["A", "T"],
        ["Q", "AO", 13],
        ["AO", "A"],
        ["O", "F", 44],
        ["F", "T"],
        ["T", "W", 122],
        ["DI", "W", 57],
        ["DI", "D", 76],
        ["W", "GR"],
        ["GR", "T", 90],
        ["GR", "DI", 89],
        ["GR", "M", 16],
        ["M", "D"],
        ["D", "C"],
        ["S", "K"],
        ["K", "T"],
      ],
    ),
  ],
  [
    "a measured loop",
    real(
      [
        ["S", 124, 58],
        ["H", 127, 58],
        ["I", 130, 73],
        ["P", 123, 58],
        ["MO", 63, 25, "hexagon"],
        ["CS", 131, 42],
        ["CO", 123, 58],
        ["ME", 128, 73],
        ["W", 134, 56, "hexagon"],
        ["SH", 116, 58],
        ["DR", 105, 42],
        ["L", 117, 42],
        ["X", 119, 25, "hexagon"],
        ["E", 121, 42],
      ],
      [
        ["S", "H"],
        ["H", "I"],
        ["I", "P"],
        ["P", "MO"],
        ["MO", "CS", 54],
        ["MO", "CO", 86],
        ["CS", "ME"],
        ["CO", "ME"],
        ["ME", "W"],
        ["W", "SH", 16],
        ["W", "DR", 13],
        ["SH", "L"],
        ["DR", "L"],
        ["L", "X"],
        ["X", "I", 13],
        ["X", "E", 16],
      ],
    ),
  ],
  [
    "a sideways roadmap with a reciprocal pair",
    real(
      [
        ["D", 110, 58],
        ["K", 97, 69],
        ["B", 124, 42],
        ["S", 117, 42],
        ["H", 121, 42],
        ["I", 117, 42],
      ],
      [
        ["D", "K", 38],
        ["D", "B", 60],
        ["D", "S", 57],
        ["S", "B"],
        ["K", "B"],
        ["B", "H"],
        ["H", "I"],
        ["I", "H", 104],
        ["B", "K", 82],
      ],
      "LR",
    ),
  ],
];

// The ship skill's diagrams, measured in the browser. Their decisions are wide, flat hexagons that
// sit diagonally close to the box each "yes" leads to.
const shipTop = real(
  [
    ["B", 86, 27],
    ["P", 77, 25, "hexagon"],
    ["L", 133, 27],
    ["D", 124, 25, "hexagon"],
    ["PR", 100, 27],
    ["R", 58, 27],
    ["M", 58, 27],
    ["C", 60, 27],
    ["X", 111, 27],
  ],
  [
    ["B", "P"],
    ["P", "L", 16],
    ["L", "D"],
    ["P", "PR", 13],
    ["PR", "R"],
    ["R", "M"],
    ["M", "D"],
    ["D", "C", 13],
    ["D", "X", 16],
    ["X", "C"],
  ],
);

const shipTests = real(
  [
    ["T", 88, 27],
    ["Q1", 131, 25, "hexagon"],
    ["Q2", 107, 25, "hexagon"],
    ["DR", 111, 42],
    ["Q3", 105, 25, "hexagon"],
    ["TB", 111, 42],
    ["KP", 123, 58],
  ],
  [
    ["T", "Q1"],
    ["Q1", "Q2", 16],
    ["Q1", "DR", 13],
    ["Q2", "Q3", 16],
    ["Q2", "DR", 13],
    ["Q3", "TB", 16],
    ["Q3", "KP", 13],
  ],
);

/** A placed box's outline as Mermaid draws it: a hexagon's points stand a quarter of its height out. */
function outline(box: PlacedBox): Point[] {
  const a = box.width / 2;
  const b = box.height / 2;
  const inset = box.shape === "hexagon" ? box.height / 4 : 0;
  const corners =
    box.shape === "hexagon"
      ? [
          [a, 0],
          [a - inset, b],
          [inset - a, b],
          [-a, 0],
          [inset - a, -b],
          [a - inset, -b],
        ]
      : [
          [a, -b],
          [a, b],
          [-a, b],
          [-a, -b],
        ];
  return corners.map(([x = 0, y = 0]) => ({ x: box.x + x, y: box.y + y }));
}

/** How far a point stands inside a convex outline; negative outside. */
function depth(polygon: readonly Point[], point: Point): number {
  let least = Infinity;
  polygon.forEach((from, at) => {
    const to = polygon[(at + 1) % polygon.length] ?? from;
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const inward =
      ((to.x - from.x) * (point.y - from.y) - (to.y - from.y) * (point.x - from.x)) / length;
    least = Math.min(least, inward);
  });
  return least;
}

/** Distance from a box's centre to its outline along a unit direction. */
function exitDistance(polygon: readonly Point[], centre: Point, direction: Point): number {
  let low = 0;
  let high = 1000;
  for (let step = 0; step < 60; step++) {
    const middle = (low + high) / 2;
    const point = { x: centre.x + direction.x * middle, y: centre.y + direction.y * middle };
    if (depth(polygon, point) > 0) low = middle;
    else high = middle;
  }
  return low;
}

/**
 * Where Mermaid docks a line on a box, on the ray from its centre toward the nearest inner point,
 * with the outward normal of the side it docks on.
 */
function dock(box: PlacedBox, toward: Point): { at: Point; normal: Point } {
  const polygon = outline(box);
  const length = Math.hypot(toward.x - box.x, toward.y - box.y);
  const ray = { x: (toward.x - box.x) / length, y: (toward.y - box.y) / length };
  const distance = exitDistance(polygon, box, ray);
  const at = { x: box.x + ray.x * distance, y: box.y + ray.y * distance };
  let nearest = { gap: Infinity, normal: ray };
  polygon.forEach((from, index) => {
    const to = polygon[(index + 1) % polygon.length] ?? from;
    const side = Math.hypot(to.x - from.x, to.y - from.y);
    const normal = { x: (to.y - from.y) / side, y: -(to.x - from.x) / side };
    const outward = normal.x * (from.x - box.x) + normal.y * (from.y - box.y) > 0 ? 1 : -1;
    const gap = Math.abs(normal.x * (at.x - from.x) + normal.y * (at.y - from.y));
    if (gap < nearest.gap - 1e-6) {
      nearest = { gap, normal: { x: normal.x * outward, y: normal.y * outward } };
    }
  });
  return { at, normal: nearest.normal };
}

/** Each routed edge as drawn: docked on both boxes, with the box its arrowhead covers. */
function drawnEdges(layout: OrganicLayout, input: OrganicInput) {
  return layout.edges.flatMap((item, at) => {
    const { source = "", target = "", labelWidth, labelHeight } = input.edges[at] ?? {};
    const inner = item.points.slice(1, -1);
    const first = inner[0];
    const last = inner.at(-1);
    if (source === target || !first || !last) return [];
    const from = dock(node(layout, source), first);
    const to = dock(node(layout, target), last);
    const back = Math.hypot(last.x - to.at.x, last.y - to.at.y);
    const tip = {
      x: to.at.x + ((last.x - to.at.x) / back) * 4,
      y: to.at.y + ((last.y - to.at.y) / back) * 4,
    };
    const arrow: Rect = { left: tip.x - 5, right: tip.x + 5, top: tip.y - 5, bottom: tip.y + 5 };
    return [
      {
        name: `${source}->${target}`,
        source,
        target,
        from,
        to,
        arrow,
        line: [from.at, ...inner, to.at],
        label: item.label,
        labelWidth,
        labelHeight,
      },
    ];
  });
}

function crossesOutline(points: readonly Point[], polygon: readonly Point[]): boolean {
  return points.slice(1).some((to, at) => {
    const from = points[at] ?? to;
    for (let step = 0; step <= 40; step++) {
      const point = {
        x: from.x + ((to.x - from.x) * step) / 40,
        y: from.y + ((to.y - from.y) * step) / 40,
      };
      if (depth(polygon, point) > 1) return true;
    }
    return false;
  });
}

describe("organic layout", () => {
  it.each(crowded)("runs no edge of %s under a box it does not end", (_name, input) => {
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const under: string[] = [];
    for (const [at, item] of layout.edges.entries()) {
      const { source, target } = input.edges[at] ?? {};
      for (const other of layout.nodes) {
        if (other.id === source || other.id === target) continue;
        if (crossesOutline(item.points, outline(other)))
          under.push(`${source}->${target}/${other.id}`);
      }
    }
    expect(under).toEqual([]);
  });

  it.each(crowded)("keeps every label of %s off every box", (_name, input) => {
    const layout = layoutOrganic(input);
    const hits: string[] = [];
    for (const [at, item] of layout.edges.entries()) {
      const { source, target, labelWidth = 0, labelHeight = 0 } = input.edges[at] ?? {};
      if (labelWidth === 0) continue;
      const label: Rect = {
        left: item.label.x - labelWidth / 2,
        right: item.label.x + labelWidth / 2,
        top: item.label.y - labelHeight / 2,
        bottom: item.label.y + labelHeight / 2,
      };
      for (const other of layout.nodes) {
        if (overlap(label, rectOf(other))) hits.push(`${source}->${target}/${other.id}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("routes past a hexagon's cut corners but around its slanted sides", () => {
    const hexagon: PlacedBox = {
      id: "q",
      x: 0,
      y: 0,
      width: 140,
      height: 40,
      shape: "hexagon",
      isGroup: false,
      parentId: null,
    };
    // A line along the lower right slanted side, from (70, 0) to (60, 20), `offset` px outside it.
    const length = Math.hypot(10, 20);
    const along = { x: -10 / length, y: 20 / length };
    const outward = { x: 20 / length, y: 10 / length };
    const routeBeside = (offset: number) => {
      const at = (step: number): PlacedBox => ({
        ...hexagon,
        id: step < 0 ? "a" : "c",
        x: 70 + outward.x * offset + along.x * step,
        y: outward.y * offset + along.y * step,
        width: 60,
        height: 30,
        shape: "box",
      });
      const [route] = routeOrganicEdges([at(-170), hexagon, at(170)], [edge("a", "c")]);
      if (!route) throw new Error("Expected a route");
      return route.points.slice(1, -1);
    };
    // 7 px out clears the outline that edges keep 4 px from, though it crosses the hexagon's box.
    const clear = routeBeside(7);
    const bend = Math.max(
      ...clear.map((point) => Math.abs((point.x - 70) * outward.x + point.y * outward.y - 7)),
    );
    expect(bend).toBeLessThan(1);
    expect(crossesOutline(routeBeside(-6), outline(hexagon))).toBe(false);
  });

  it("ends a line into a hexagon clear of its slanted sides", () => {
    const placed: PlacedBox[] = [
      {
        id: "q",
        x: 200,
        y: 0,
        width: 140,
        height: 40,
        shape: "hexagon",
        isGroup: false,
        parentId: null,
      },
      {
        id: "d",
        x: 60,
        y: -110,
        width: 120,
        height: 40,
        shape: "box",
        isGroup: false,
        parentId: null,
      },
    ];
    const [into] = routeOrganicEdges(placed, [edge("d", "q")]);
    const [q] = placed;
    if (!into || !q) throw new Error("Expected a route and the hexagon");
    // Mermaid ends the line where the ray from the centre to the last inner point leaves the
    // hexagon, and moves any inner point within 4 px of that end.
    const last = into.points.at(-2);
    if (!last) throw new Error("Expected an inner point");
    const away = Math.hypot(last.x - q.x, last.y - q.y);
    const direction = { x: (last.x - q.x) / away, y: (last.y - q.y) / away };
    expect(away - exitDistance(outline(q), q, direction)).toBeGreaterThanOrEqual(4);
  });

  it("keeps lines and labels off a group's title and frame", () => {
    // The prove fixture's flowchart, as measured in the browser.
    const input: OrganicInput = {
      nodes: [
        { ...group("Release"), titleWidth: 37, titleHeight: 17 },
        box("Draft", 52, 21),
        { ...box("Checks", 86, 25), shape: "hexagon" },
        box("Repair", 97, 27),
        box("Merge", 58, 27, "Release"),
        box("Watch", 101, 27, "Release"),
      ],
      edges: [
        edge("Draft", "Checks"),
        edge("Checks", "Repair", [13, 17]),
        edge("Repair", "Checks"),
        edge("Checks", "Merge", [16, 17]),
        edge("Merge", "Watch", [33, 17]),
      ],
    };
    const layout = layoutOrganic(input);
    const frame = rectOf(node(layout, "Release"));
    const middle = (frame.left + frame.right) / 2;
    const title: Rect = {
      left: middle - 37 / 2,
      right: middle + 37 / 2,
      top: frame.top,
      bottom: frame.top + 17,
    };
    for (const [at, item] of layout.edges.entries()) {
      const inner = item.points.slice(1, -1);
      const across = inner.some((point, step) => {
        const next = inner[step + 1];
        return next !== undefined && hitsRect(point, next, title);
      });
      expect(across).toBe(false);
      const { labelWidth = 0, labelHeight = 0 } = input.edges[at] ?? {};
      if (labelWidth === 0) continue;
      const label: Rect = {
        left: item.label.x - labelWidth / 2,
        right: item.label.x + labelWidth / 2,
        top: item.label.y - labelHeight / 2,
        bottom: item.label.y + labelHeight / 2,
      };
      expect(overlap(label, title)).toBe(false);
      const within =
        label.left >= frame.left &&
        label.right <= frame.right &&
        label.top >= frame.top &&
        label.bottom <= frame.bottom;
      expect(within || !overlap(label, frame)).toBe(true);
    }
  });

  it.each(shapes)("lays out %s the same way every time", (_name, input) => {
    expect(layoutOrganic(input)).toEqual(layoutOrganic(input));
  });

  it.each(shapes)("never overlaps two boxes in %s", (_name, input) => {
    const layout = layoutOrganic(input);
    expect(finite(layout)).toBe(true);
    expect(overlaps(layout)).toEqual([]);
    expect(layout.nodes).toHaveLength(input.nodes.length);
    expect(Math.min(...layout.nodes.map((item) => rectOf(item).left))).toBeGreaterThanOrEqual(
      -1e-6,
    );
  });

  it.each(shapes)("routes every edge of %s through at least three points", (_name, input) => {
    const layout = layoutOrganic(input);
    expect(layout.edges).toHaveLength(input.edges.length);
    for (const item of layout.edges) expect(item.points.length).toBeGreaterThanOrEqual(3);
  });

  // Mermaid ends an edge where the line from a box's centre to the nearest inner point leaves the
  // box, and shifts any inner point within 4 px of that end, which kinks the arrowhead.
  it.each(shapes)("keeps inner points of %s clear of the arrowheads", (_name, input) => {
    const layout = layoutOrganic(input);
    const exit = (from: PlacedBox, toward: Point): Point => {
      const dx = toward.x - from.x;
      const dy = toward.y - from.y;
      const t = Math.min(
        dx === 0 ? Infinity : from.width / 2 / Math.abs(dx),
        dy === 0 ? Infinity : from.height / 2 / Math.abs(dy),
      );
      return { x: from.x + dx * t, y: from.y + dy * t };
    };
    const gap = (a: Point, b: Point) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    for (const [at, item] of layout.edges.entries()) {
      const { source, target } = input.edges[at] ?? {};
      const inner = item.points.slice(1, -1);
      const first = inner[0];
      const last = inner.at(-1);
      if (!source || !target || source === target || !first || !last) continue;
      expect(gap(first, exit(node(layout, source), first))).toBeGreaterThanOrEqual(4);
      expect(gap(last, exit(node(layout, target), last))).toBeGreaterThanOrEqual(4);
    }
  });

  it("folds a long chain far tighter than a single row", () => {
    for (const direction of ["LR", "TB"]) {
      const layout = layoutOrganic({
        nodes: nodesNamed(8),
        edges: chain(8),
        options: { direction },
      });
      const ratio = Math.max(layout.width, layout.height) / Math.min(layout.width, layout.height);
      // One row of eight 120 x 40 boxes is about 25 times as long as it is deep.
      expect(ratio).toBeLessThan(3);
      expect(layout.width * layout.height).toBeLessThan(8 * 160 * 80 * 1.6);
    }
  });

  it("starts the flow at the top left", () => {
    const layout = layoutOrganic({ nodes: nodesNamed(8), edges: chain(8) });
    const start = node(layout, "n0");
    const others = layout.nodes.filter((item) => item.id !== "n0");
    expect(rectOf(start).top).toBeLessThanOrEqual(
      Math.min(...others.map((item) => rectOf(item).top)) + 1,
    );
  });

  it("bows reciprocal edges to opposite sides", () => {
    const layout = layoutOrganic({
      nodes: [box("ship"), box("improve")],
      edges: [edge("ship", "improve", [80, 16]), edge("improve", "ship", [80, 16])],
    });
    const ship = node(layout, "ship");
    const improve = node(layout, "improve");
    const axis = { x: improve.x - ship.x, y: improve.y - ship.y };
    const side = (point: Point) =>
      Math.sign(axis.x * (point.y - ship.y) - axis.y * (point.x - ship.x));
    const [there, back] = layout.edges;
    expect(there && back).toBeTruthy();
    if (!there || !back) return;
    expect(side(there.label) * side(back.label)).toBe(-1);
    const labelRect = (point: Point): Rect => ({
      left: point.x - 40,
      right: point.x + 40,
      top: point.y - 8,
      bottom: point.y + 8,
    });
    expect(overlap(labelRect(there.label), labelRect(back.label))).toBe(false);
  });

  it("keeps edge labels off every box", () => {
    const input: OrganicInput = {
      nodes: nodesNamed(9),
      edges: [...chain(9, [64, 18]), edge("n8", "n0", [64, 18]), edge("n2", "n6", [64, 18])],
    };
    const layout = layoutOrganic(input);
    for (const item of layout.edges) {
      const label: Rect = {
        left: item.label.x - 32,
        right: item.label.x + 32,
        top: item.label.y - 9,
        bottom: item.label.y + 9,
      };
      for (const other of layout.nodes) expect(overlap(label, rectOf(other))).toBe(false);
    }
  });

  it("bends an edge around a box in its way", () => {
    const placed: PlacedBox[] = ["a", "b", "c"].map((id, at) => ({
      id,
      x: at * 200,
      y: 0,
      width: 120,
      height: 40,
      shape: "box",
      isGroup: false,
      parentId: null,
    }));
    const [route] = routeOrganicEdges(placed, [edge("a", "c")]);
    const middle = placed[1];
    if (!route || !middle) throw new Error("Expected a route and a middle box");
    expect(route.points.length).toBeGreaterThanOrEqual(3);
    const inner = route.points.slice(1, -1);
    const blocked = inner.some((point, at) => {
      const next = inner[at + 1];
      return next !== undefined && hitsRect(point, next, rectOf(middle));
    });
    expect(blocked).toBe(false);
  });

  it("loops a self edge outside its box", () => {
    const self = edge("a", "a", [40, 16]);
    const layout = layoutOrganic({ nodes: [box("a"), box("b")], edges: [edge("a", "b"), self] });
    const loop = layout.edges.find((item) => item.id === self.id);
    if (!loop) throw new Error("Expected the loop");
    expect(loop.points.length).toBeGreaterThanOrEqual(4);
    expect(loop.points.every((point) => Number.isFinite(point.x) && Number.isFinite(point.y))).toBe(
      true,
    );
    const a = rectOf(node(layout, "a"));
    const outside = loop.points
      .slice(1, -1)
      .filter(
        (point) => point.x < a.left || point.x > a.right || point.y < a.top || point.y > a.bottom,
      );
    expect(outside.length).toBeGreaterThanOrEqual(2);
  });

  it("places multiple unlabelled self loops on distinct sides of their box", () => {
    const first = edge("a", "a");
    const second = edge("a", "a");
    const layout = layoutOrganic({ nodes: [box("a")], edges: [first, second] });
    const routeA = layout.edges.find((item) => item.id === first.id);
    const routeB = layout.edges.find((item) => item.id === second.id);
    expect(routeA).toBeDefined();
    expect(routeB).toBeDefined();
    expect(routeA?.points).not.toEqual(routeB?.points);
  });

  it("recognises flowcharts past multi-line directives and empty frontmatter", () => {
    expect(isFlowchart('%%{\n  init: {"theme": "base"}\n}%%\nflowchart TD\nA-->B')).toBe(true);
    expect(isFlowchart("---\n---\nflowchart LR\nA-->B")).toBe(true);
    expect(isFlowchart("---\n---\nsequenceDiagram\nA->>B: hi")).toBe(false);
  });

  it("keeps children inside their group, below its title, and groups apart", () => {
    const input: OrganicInput = {
      nodes: [
        group("outer"),
        group("inner", "outer"),
        box("x", 100, 40, "outer"),
        box("y", 140, 50, "inner"),
        box("z", 90, 36, "inner"),
        group("side"),
        box("s1", 110, 40, "side"),
        box("s2", 110, 40, "side"),
        box("free"),
      ],
      edges: [
        edge("free", "x"),
        edge("x", "y", [40, 16]),
        edge("y", "z"),
        edge("z", "s1"),
        edge("s1", "s2"),
        edge("s2", "free"),
        edge("free", "inner"),
      ],
    };
    const layout = layoutOrganic(input);
    expect(finite(layout)).toBe(true);
    expect(overlaps(layout)).toEqual([]);
    for (const child of layout.nodes) {
      if (child.parentId === null) continue;
      const parent = rectOf(node(layout, child.parentId));
      const own = rectOf(child);
      expect(own.left).toBeGreaterThan(parent.left);
      expect(own.right).toBeLessThan(parent.right);
      expect(own.top).toBeGreaterThanOrEqual(parent.top + 18);
      expect(own.bottom).toBeLessThan(parent.bottom);
    }
    expect(overlap(rectOf(node(layout, "outer")), rectOf(node(layout, "side")))).toBe(false);
    expect(node(layout, "outer").width).toBeGreaterThanOrEqual(60 + 8);
  });

  it("swaps folded-band siblings to remove avoidable edge crossings", () => {
    // Mirrors ship/SKILL.md: L (listed first) jumps to S on the second band while PR feeds V below.
    const hex = (id: string, width: number, height: number): OrganicNodeInput => ({
      ...box(id, width, height),
      shape: "hexagon",
    });
    const input: OrganicInput = {
      nodes: [
        box("B", 130, 50),
        hex("R", 140, 46),
        box("L", 130, 50),
        box("PR", 130, 50),
        box("V", 130, 44),
        hex("F", 130, 32),
        box("FX", 60, 30),
        box("PK", 120, 42),
        hex("G", 130, 32),
        box("O", 120, 42),
        box("M", 130, 48),
        hex("S", 130, 32),
        box("D", 110, 42),
        box("X", 120, 42),
        hex("LC", 130, 32),
        box("C", 70, 30),
        box("RB", 130, 44),
      ],
      edges: [
        edge("B", "R"),
        edge("R", "L", [22, 16]),
        edge("R", "PR", [18, 16]),
        edge("PR", "V"),
        edge("V", "F"),
        edge("F", "FX", [70, 16]),
        edge("FX", "V"),
        edge("F", "PK", [60, 16]),
        edge("F", "G", [18, 16]),
        edge("G", "O", [22, 16]),
        edge("O", "M"),
        edge("G", "M", [18, 16]),
        edge("L", "S"),
        edge("M", "S"),
        edge("S", "D", [18, 16]),
        edge("S", "X", [22, 16]),
        edge("X", "LC"),
        edge("LC", "C", [22, 16]),
        edge("LC", "RB", [18, 16]),
        edge("D", "C"),
      ],
    };
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const p = (id: string) => node(layout, id);
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      turn(c, d, a) * turn(c, d, b) < 0 && turn(a, b, c) * turn(a, b, d) < 0;
    expect(cross(p("L"), p("S"), p("PR"), p("V"))).toBe(false);
  });

  it("handles a narrow tall hexagon without degenerating its outline", () => {
    const layout = layoutOrganic({
      nodes: [{ ...box("a", 30, 80), shape: "hexagon" }, box("b", 90, 40)],
      edges: [edge("a", "b")],
    });
    expect(finite(layout)).toBe(true);
    expect(overlaps(layout)).toEqual([]);
  });

  it("keeps a short diagonal labelled edge off the target's back face", () => {
    // Mirrors grill-me/SKILL.md: C sits just above-right of D with a short "yes" label.
    const input = real(
      [
        ["A", 113, 42],
        ["B", 100, 73],
        ["C", 99, 25, "hexagon"],
        ["D", 124, 27],
        ["PR", 122, 27],
        ["E", 74, 25, "hexagon"],
        ["PS", 131, 42],
        ["F", 133, 42],
      ],
      [
        ["A", "B"],
        ["B", "C"],
        ["C", "B", 13],
        ["C", "D", 16],
        ["D", "PR", 77],
        ["D", "E"],
        ["E", "PS", 78],
        ["E", "F", 94],
      ],
    );
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const d = node(layout, "D");
    const cd = layout.edges[3];
    expect(cd).toBeDefined();
    if (!cd) return;
    // The arrow must enter D from above/beside rather than looping below D's bottom edge.
    const bottom = d.y + d.height / 2;
    for (const point of cd.points.slice(1, -1)) {
      expect(point.y).toBeLessThan(bottom);
    }
    expect(crossesOutline(cd.points.slice(1, -1), outline(d))).toBe(false);
  });

  const ships: [string, OrganicInput][] = [
    ["the ship skill's flow", shipTop],
    ["the ship skill's test triage", shipTests],
  ];
  const docked = [...crowded, ...ships];

  it.each(docked)("docks every edge of %s on sides that face each other", (_name, input) => {
    const layout = layoutOrganic(input);
    const away: string[] = [];
    for (const edge of drawnEdges(layout, input)) {
      const source = node(layout, edge.source);
      const target = node(layout, edge.target);
      const length = Math.hypot(target.x - source.x, target.y - source.y);
      const toward = { x: (target.x - source.x) / length, y: (target.y - source.y) / length };
      if (edge.from.normal.x * toward.x + edge.from.normal.y * toward.y < -0.15) {
        away.push(`${edge.name} leaves ${edge.source} facing away`);
      }
      if (edge.to.normal.x * -toward.x + edge.to.normal.y * -toward.y < -0.15) {
        away.push(`${edge.name} enters ${edge.target} from behind`);
      }
    }
    expect(away).toEqual([]);
  });

  it.each(docked)("runs no line of %s through another edge's arrowhead", (_name, input) => {
    const layout = layoutOrganic(input);
    const edges = drawnEdges(layout, input);
    const hits: string[] = [];
    for (const edge of edges) {
      for (const other of edges) {
        // Arrowheads into the same box are spread apart along its side once drawn.
        if (other === edge || other.target === edge.target) continue;
        const through = other.line.some((point, at) => {
          const next = other.line[at + 1];
          return next !== undefined && hitsRect(point, next, edge.arrow);
        });
        if (through) hits.push(`${other.name} through ${edge.name}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it.each(docked)("keeps every label of %s off its own docked arrowhead", (_name, input) => {
    const layout = layoutOrganic(input);
    const covered = drawnEdges(layout, input)
      .filter(({ label, labelWidth = 0, labelHeight = 0, arrow }) => {
        const rect: Rect = {
          left: label.x - labelWidth / 2,
          right: label.x + labelWidth / 2,
          top: label.y - labelHeight / 2,
          bottom: label.y + labelHeight / 2,
        };
        return labelWidth > 0 && overlap(rect, arrow);
      })
      .map((edge) => edge.name);
    expect(covered).toEqual([]);
  });

  it.each(ships)("crosses no two edges of %s", (_name, input) => {
    const layout = layoutOrganic(input);
    const edges = drawnEdges(layout, input);
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const crossings: string[] = [];
    edges.forEach((edge, at) => {
      for (const other of edges.slice(at + 1)) {
        // Edges that share a box meet at it; only a crossing away from it counts.
        const shared = [edge.source, edge.target]
          .filter((id) => id === other.source || id === other.target)
          .map((id) => rectOf(node(layout, id)));
        const cross = edge.line.slice(1).some((b, i) =>
          other.line.slice(1).some((d, j) => {
            const a = edge.line[i];
            const c = other.line[j];
            if (
              !a ||
              !c ||
              turn(c, d, a) * turn(c, d, b) >= 0 ||
              turn(a, b, c) * turn(a, b, d) >= 0
            ) {
              return false;
            }
            const t = turn(c, d, a) / (turn(c, d, a) - turn(c, d, b));
            const point = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
            return !shared.some(
              (rect) =>
                point.x > rect.left - 10 &&
                point.x < rect.right + 10 &&
                point.y > rect.top - 10 &&
                point.y < rect.bottom + 10,
            );
          }),
        );
        if (cross) crossings.push(`${edge.name} x ${other.name}`);
      }
    });
    expect(crossings).toEqual([]);
  });

  it("takes a decision's yes branch to the flat hexagon beside it without hooking under it", () => {
    const layout = layoutOrganic(shipTests);
    const q2 = node(layout, "Q2");
    const yes = drawnEdges(layout, shipTests).find((edge) => edge.name === "Q1->Q2");
    if (!yes) throw new Error("Expected Q1->Q2");
    // Q1 sits above and to the right, so the arrow reaches Q2's top or its right point.
    expect(Math.max(...yes.line.map((point) => point.y))).toBeLessThan(q2.y + q2.height / 2);
    expect(yes.to.normal.y).toBeLessThanOrEqual(0);
  });

  it("leaves a decision toward a box below it, not over its top past an arriving arrow", () => {
    const layout = layoutOrganic(shipTop);
    const d = node(layout, "D");
    const yes = drawnEdges(layout, shipTop).find((edge) => edge.name === "D->X");
    if (!yes) throw new Error("Expected D->X");
    // X sits below and to the left of D, whose top takes the arrow from Merge.
    expect(yes.from.normal.y).toBeGreaterThanOrEqual(0);
    expect(Math.min(...yes.line.map((point) => point.y))).toBeGreaterThan(d.y - d.height / 2);
  });

  it("untangles symmetric branch crossings around a folded U-turn", () => {
    // Mirrors ui-ux-loop/SKILL.md: symmetric branches MO -> {FS, FO} -> V sit at the fold.
    const input = real(
      [
        ["S", 112, 42],
        ["P", 119, 58],
        ["R", 113, 58],
        ["M", 122, 58],
        ["MO", 63, 25, "hexagon"],
        ["FS", 95, 27],
        ["FO", 118, 27],
        ["V", 127, 42],
        ["I", 119, 58],
        ["U", 128, 42],
        ["X", 119, 25, "hexagon"],
        ["E", 121, 42],
      ],
      [
        ["S", "P"],
        ["P", "R"],
        ["R", "M"],
        ["M", "MO"],
        ["MO", "FS", 54],
        ["MO", "FO", 86],
        ["FS", "V"],
        ["FO", "V"],
        ["V", "I"],
        ["I", "U"],
        ["U", "X"],
        ["X", "R", 13],
        ["X", "E", 16],
      ],
    );
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const p = (id: string) => node(layout, id);
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      turn(c, d, a) * turn(c, d, b) < 0 && turn(a, b, c) * turn(a, b, d) < 0;
    expect(cross(p("MO"), p("FO"), p("FS"), p("V"))).toBe(false);
    expect(cross(p("MO"), p("FS"), p("FO"), p("V"))).toBe(false);
  });

  it("keeps parallel edges separated without crossing a neighbouring sibling branch", () => {
    // Mirrors prototype/SKILL.md: two parallel edges Q -> H sit beside direct sibling Q -> V.
    const input = real(
      [
        ["Q", 136, 25, "hexagon"],
        ["H", 126, 42],
        ["V", 132, 42],
        ["P", 132, 42],
        ["S", 115, 42],
        ["R", 118, 73],
      ],
      [
        ["Q", "H", 56],
        ["Q", "V", 147],
        ["Q", "H", 128],
        ["Q", "P", 96],
        ["H", "S"],
        ["V", "S"],
        ["P", "S"],
        ["S", "R"],
      ],
    );
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const q = node(layout, "Q");
    const qh1 = layout.edges[0];
    const qv = layout.edges[1];
    const qh2 = layout.edges[2];
    expect(qh1 && qv && qh2).toBeTruthy();
    if (!qh1 || !qv || !qh2) return;
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      turn(c, d, a) * turn(c, d, b) < 0 && turn(a, b, c) * turn(a, b, d) < 0;
    const inner = (pts: readonly Point[]) => pts.slice(1, -1);
    const pathsCross = (a: readonly Point[], b: readonly Point[]) =>
      a.slice(1).some((a2, i) =>
        b.slice(1).some((b2, j) => {
          const a1 = a[i];
          const b1 = b[j];
          return a1 !== undefined && b1 !== undefined && cross(a1, a2, b1, b2);
        }),
      );
    // Q -> V must leave Q's front side rather than wrapping over Q's top face.
    expect(Math.min(...inner(qv.points).map((pt) => pt.y))).toBeGreaterThanOrEqual(
      q.y - q.height / 2,
    );
    expect(crossesOutline(inner(qv.points), outline(q))).toBe(false);
    expect(pathsCross(inner(qh1.points), inner(qv.points))).toBe(false);
    const mid = (pts: readonly Point[]) => pts[Math.floor(pts.length / 2)] ?? { x: 0, y: 0 };
    const m1 = mid(qh1.points);
    const m2 = mid(qh2.points);
    expect(Math.hypot(m1.x - m2.x, m1.y - m2.y)).toBeGreaterThanOrEqual(16);
  });
});

describe("edge labels on drawn lines", () => {
  const placed = (
    id: string,
    x: number,
    y: number,
    width: number,
    height: number,
    shape: Outline = "box",
  ): PlacedBox => ({ id, x, y, width, height, shape, isGroup: false, parentId: null });

  const rectAt = (point: Point, width: number, height: number): Rect => ({
    left: point.x - width / 2,
    right: point.x + width / 2,
    top: point.y - height / 2,
    bottom: point.y + height / 2,
  });

  const straight = (from: Point, to: Point): Point[] =>
    Array.from({ length: 41 }, (_, step) => ({
      x: from.x + ((to.x - from.x) * step) / 40,
      y: from.y + ((to.y - from.y) * step) / 40,
    }));

  function along(points: readonly Point[], share: number): Point {
    const lengths = points.map((point, at) => {
      const before = points[at - 1] ?? point;
      return Math.hypot(point.x - before.x, point.y - before.y);
    });
    let left = share * lengths.reduce((sum, length) => sum + length, 0);
    for (let at = 1; at < points.length; at++) {
      const from = points[at - 1] ?? { x: 0, y: 0 };
      const to = points[at] ?? from;
      const length = lengths[at] ?? 0;
      if (left <= length && length > 0) {
        return {
          x: from.x + ((to.x - from.x) * left) / length,
          y: from.y + ((to.y - from.y) * left) / length,
        };
      }
      left -= length;
    }
    return points.at(-1) ?? { x: 0, y: 0 };
  }

  /**
   * Least gap between a label and the open chevron Mermaid draws at a line's end: tip 1.6 px past
   * the end, arms 3.4 px back and 2.6 px aside, in 1.4 px strokes.
   */
  function chevronGap(points: readonly Point[], rect: Rect): number {
    const end = points.at(-1) ?? { x: 0, y: 0 };
    const before = points.at(-2) ?? end;
    const length = Math.hypot(end.x - before.x, end.y - before.y);
    const forward = { x: (end.x - before.x) / length, y: (end.y - before.y) / length };
    const tip = { x: end.x + forward.x * 1.6, y: end.y + forward.y * 1.6 };
    const arms = [1, -1].map((sign) => ({
      x: end.x - forward.x * 3.4 - forward.y * 2.6 * sign,
      y: end.y - forward.y * 3.4 + forward.x * 2.6 * sign,
    }));
    let least = Infinity;
    for (const arm of arms) {
      for (let step = 0; step <= 20; step++) {
        const x = arm.x + ((tip.x - arm.x) * step) / 20;
        const y = arm.y + ((tip.y - arm.y) * step) / 20;
        const dx = Math.max(rect.left - x, 0, x - rect.right);
        const dy = Math.max(rect.top - y, 0, y - rect.bottom);
        least = Math.min(least, Math.hypot(dx, dy) - 0.7);
      }
    }
    return least;
  }

  it("centres ui-ux-loop's yes label on the middle of the line Mermaid drew", () => {
    // "Stop condition met? -->|yes| Final report" as drawn at 05c7eab, where its label sat 0.79 of
    // the way along, against the arrowhead.
    const yes = flattenPath(
      "M267.607,69.555L267.68,67.049C267.753,64.543,267.898,59.53,268.471,54.82C269.044,50.109,270.045,45.701,271.085,41.594C272.125,37.488,273.203,33.684,274.32,30.181C275.437,26.679,276.594,23.479,277.788,20.581C278.983,17.683,280.217,15.087,281.791,13.907C283.366,12.727,285.282,12.964,286.239,13.083L287.197,13.201",
    );
    const boxes = [
      placed("X", 267.24, 82.14, 119, 25.17, "hexagon"),
      placed("E", 351.67, 21.17, 121, 42.34),
    ];
    const spot = placeEdgeLabels(boxes, [
      {
        id: "yes",
        points: yes,
        startArrow: false,
        endArrow: true,
        labelWidth: 22,
        labelHeight: 15,
      },
    ]).get("yes");
    if (!spot) throw new Error("Expected a spot for the yes label");
    const middle = along(yes, 0.5);
    expect(Math.hypot(spot.x - middle.x, spot.y - middle.y)).toBeLessThan(0.5);
    expect(chevronGap(yes, rectAt(spot, 22, 15))).toBeGreaterThanOrEqual(3);
  });

  it("slides a label along its line off a box that sits on the middle", () => {
    const line = straight({ x: 0, y: 0 }, { x: 200, y: 0 });
    const box = placed("B", 100, 10, 40, 10);
    const spot = placeEdgeLabels(
      [box],
      [
        {
          id: "e",
          points: line,
          startArrow: false,
          endArrow: true,
          labelWidth: 30,
          labelHeight: 15,
        },
      ],
    ).get("e");
    if (!spot) throw new Error("Expected a spot");
    expect(Math.abs(spot.y)).toBeLessThan(0.01);
    expect(overlap(rectAt(spot, 30, 15), rectOf(box))).toBe(false);
    expect(chevronGap(line, rectAt(spot, 30, 15))).toBeGreaterThanOrEqual(3);
    // As near the middle as clearing the box allows.
    expect(Math.abs(spot.x - 100)).toBeLessThan(50);
  });

  it("moves a label on a short line back from its arrowhead", () => {
    const line = straight({ x: 0, y: 0 }, { x: 40, y: 0 });
    const spot = placeEdgeLabels(
      [],
      [
        {
          id: "e",
          points: line,
          startArrow: false,
          endArrow: true,
          labelWidth: 30,
          labelHeight: 15,
        },
      ],
    ).get("e");
    if (!spot) throw new Error("Expected a spot");
    expect(Math.abs(spot.y)).toBeLessThan(0.01);
    expect(chevronGap(line, rectAt(spot, 30, 15))).toBeGreaterThanOrEqual(3);
    expect(spot.x).toBeGreaterThan(10);
  });

  it("keeps two labels apart where their lines cross at the middle", () => {
    const lines = [
      straight({ x: 0, y: 0 }, { x: 200, y: 200 }),
      straight({ x: 200, y: 0 }, { x: 0, y: 200 }),
    ].map((points, at) => ({
      id: `e${at}`,
      points,
      startArrow: false,
      endArrow: true,
      labelWidth: 40,
      labelHeight: 15,
    }));
    const spots = placeEdgeLabels([], lines);
    const [first, second] = ["e0", "e1"].map((id) => spots.get(id));
    if (!first || !second) throw new Error("Expected both spots");
    expect(overlap(rectAt(first, 40, 15), rectAt(second, 40, 15))).toBe(false);
  });

  it("moves a label on a short reverse line away from its start arrowhead", () => {
    const line = straight({ x: 0, y: 0 }, { x: 40, y: 0 });
    const spot = placeEdgeLabels(
      [],
      [
        {
          id: "e",
          points: line,
          startArrow: true,
          endArrow: false,
          labelWidth: 30,
          labelHeight: 15,
        },
      ],
    ).get("e");
    if (!spot) throw new Error("Expected a spot");
    expect(Math.abs(spot.y)).toBeLessThan(0.01);
    expect(chevronGap([...line].reverse(), rectAt(spot, 30, 15))).toBeGreaterThanOrEqual(3);
    expect(spot.x).toBeGreaterThan(20);
  });

  it("preserves scientific-notation coordinates in flattenPath", () => {
    const line = flattenPath("M1e-7,10L100,1.7763568394002505e-15");
    expect(line).toHaveLength(2);
    expect(line[0]?.x).toBeCloseTo(1e-7, 10);
    expect(line[0]?.y).toBe(10);
    expect(line[1]?.x).toBe(100);
    expect(line[1]?.y).toBeCloseTo(1.7763568394002505e-15, 16);

    const curve = flattenPath("M0,0C1e-7,10,50,10,100,0");
    expect(curve.length).toBeGreaterThan(2);
    expect(curve.at(-1)).toEqual({ x: 100, y: 0 });
  });

  it("does not exit relaxation early while an edge still cuts through an unrelated box", () => {
    const input: OrganicInput = {
      nodes: [
        ...Array.from({ length: 6 }, (_, i) => ({
          id: String(i),
          width: 120,
          height: 40,
          ...(i < 3 ? { parentId: "g" } : {}),
        })),
        { id: "g", width: 1, height: 1, isGroup: true, titleWidth: 36, titleHeight: 18 },
      ],
      edges: "01 02 23 04 35 12 24 41".split(" ").map((id) => ({
        id,
        source: id[0] ?? "0",
        target: id[1] ?? "1",
        ...(["23", "35"].includes(id) ? { labelWidth: 52, labelHeight: 18 } : {}),
      })),
    };
    const layout = layoutOrganic(input);
    const nonGroups = layout.nodes.filter((item) => !item.isGroup);
    const endsById = new Map(input.edges.map((e) => [e.id, e]));
    for (const item of layout.edges) {
      const ends = endsById.get(item.id);
      const inner = item.points.slice(1, -1);
      for (const other of nonGroups) {
        if (other.id === ends?.source || other.id === ends?.target) continue;
        const boxRect = rectOf(other);
        const hits = inner.some((point, at) => {
          const next = inner[at + 1];
          return next !== undefined && hitsRect(point, next, boxRect);
        });
        expect(hits, `edge ${item.id} must stay clear of node ${other.id}`).toBe(false);
      }
    }
  });

  it("lays out folded parallel branches without crossings (ship workflow)", () => {
    const input: OrganicInput = {
      nodes: [
        { id: "B", width: 86, height: 27, shape: "box" },
        { id: "P", width: 77, height: 25, shape: "hexagon" },
        { id: "RL", width: 75, height: 27, shape: "box" },
        { id: "D", width: 124, height: 25, shape: "hexagon" },
        { id: "PR", width: 75, height: 27, shape: "box" },
        { id: "RP", width: 75, height: 27, shape: "box" },
        { id: "M", width: 58, height: 27, shape: "box" },
        { id: "C", width: 60, height: 27, shape: "box" },
        { id: "X", width: 111, height: 27, shape: "box" },
        { id: "L", width: 123, height: 42, shape: "box" },
      ],
      edges: [
        { id: "e0", source: "B", target: "P" },
        { id: "e1", source: "P", target: "RL", labelWidth: 22, labelHeight: 15 },
        { id: "e2", source: "RL", target: "L" },
        { id: "e3", source: "L", target: "D" },
        { id: "e4", source: "P", target: "PR", labelWidth: 19, labelHeight: 15 },
        { id: "e5", source: "PR", target: "RP" },
        { id: "e6", source: "RP", target: "M" },
        { id: "e7", source: "M", target: "D" },
        { id: "e8", source: "D", target: "C", labelWidth: 19, labelHeight: 15 },
        { id: "e9", source: "D", target: "X", labelWidth: 22, labelHeight: 15 },
        { id: "e10", source: "X", target: "C" },
      ],
      options: { direction: "TD" },
    };
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const endsById = new Map(input.edges.map((e) => [e.id, e]));
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      Math.max(a.x, b.x) >= Math.min(c.x, d.x) &&
      Math.max(c.x, d.x) >= Math.min(a.x, b.x) &&
      Math.max(a.y, b.y) >= Math.min(c.y, d.y) &&
      Math.max(c.y, d.y) >= Math.min(a.y, b.y) &&
      turn(c, d, a) * turn(c, d, b) < 0 &&
      turn(a, b, c) * turn(a, b, d) < 0;
    let crossings = 0;
    for (let i = 0; i < layout.edges.length; i += 1) {
      const a = layout.edges[i]!;
      const ea = endsById.get(a.id)!;
      for (let j = i + 1; j < layout.edges.length; j += 1) {
        const b = layout.edges[j]!;
        const eb = endsById.get(b.id)!;
        if (
          ea.source === eb.source ||
          ea.source === eb.target ||
          ea.target === eb.source ||
          ea.target === eb.target
        ) {
          continue;
        }
        for (let ia = 1; ia < a.points.length; ia += 1) {
          for (let ib = 1; ib < b.points.length; ib += 1) {
            if (cross(a.points[ia - 1]!, a.points[ia]!, b.points[ib - 1]!, b.points[ib]!)) {
              crossings += 1;
            }
          }
        }
      }
    }
    expect(crossings).toBe(0);
  });

  it("keeps multi-line fan edge labels off sibling arrows", () => {
    const input: OrganicInput = {
      nodes: [
        { id: "Q", width: 136, height: 25, shape: "hexagon" },
        { id: "H", width: 126, height: 42, shape: "box" },
        { id: "V", width: 132, height: 42, shape: "box" },
        { id: "P", width: 132, height: 42, shape: "box" },
        { id: "S", width: 115, height: 42, shape: "box" },
        { id: "R", width: 118, height: 73, shape: "box" },
      ],
      edges: [
        { id: "e0", source: "Q", target: "H", labelWidth: 63, labelHeight: 15 },
        { id: "e1", source: "Q", target: "V", labelWidth: 82, labelHeight: 29 },
        { id: "e2", source: "Q", target: "H", labelWidth: 71, labelHeight: 29 },
        { id: "e3", source: "Q", target: "P", labelWidth: 68, labelHeight: 29 },
        { id: "e4", source: "H", target: "S" },
        { id: "e5", source: "V", target: "S" },
        { id: "e6", source: "P", target: "S" },
        { id: "e7", source: "S", target: "R" },
      ],
      options: { direction: "TD" },
    };
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const edgeById = new Map(input.edges.map((e) => [e.id, e]));
    for (const labelled of layout.edges) {
      const meta = edgeById.get(labelled.id);
      if (!meta?.labelWidth || !meta.labelHeight) continue;
      const boxRect: Rect = {
        left: labelled.label.x - meta.labelWidth / 2,
        right: labelled.label.x + meta.labelWidth / 2,
        top: labelled.label.y - meta.labelHeight / 2,
        bottom: labelled.label.y + meta.labelHeight / 2,
      };
      for (const other of layout.edges) {
        if (other.id === labelled.id) continue;
        const inner = other.points.slice(1, -1);
        const hit = inner.some((pt, at) => {
          const next = inner[at + 1];
          return next !== undefined && hitsRect(pt, next, boxRect);
        });
        expect(hit, `label ${labelled.id} must clear sibling edge ${other.id}`).toBe(false);
      }
    }
  });

  it("tucks a secondary disconnected component into the main piece's footprint pocket", () => {
    const input: OrganicInput = {
      nodes: [
        { id: "K", width: 102, height: 42, shape: "box" },
        { id: "R", width: 64, height: 27, shape: "box" },
        { id: "P", width: 104, height: 27, shape: "box" },
        { id: "B", width: 81, height: 27, shape: "box" },
        { id: "A", width: 90, height: 25, shape: "hexagon" },
        { id: "L", width: 98, height: 27, shape: "box" },
        { id: "X", width: 87, height: 21, shape: "box" },
        { id: "E", width: 133, height: 42, shape: "box" },
      ],
      edges: [
        { id: "e0", source: "K", target: "R" },
        { id: "e1", source: "R", target: "P" },
        { id: "e2", source: "P", target: "B" },
        { id: "e3", source: "B", target: "A" },
        { id: "e4", source: "A", target: "P", labelWidth: 19, labelHeight: 15 },
        { id: "e5", source: "A", target: "L", labelWidth: 22, labelHeight: 15 },
        { id: "e6", source: "L", target: "P" },
        { id: "e7", source: "X", target: "E" },
      ],
      options: { direction: "TD" },
    };
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const main = layout.nodes.filter((item) => !["X", "E"].includes(item.id));
    const exit = layout.nodes.filter((item) => ["X", "E"].includes(item.id));
    let minGap = Number.POSITIVE_INFINITY;
    for (const a of main) {
      const ra = rectOf(a);
      for (const b of exit) {
        const rb = rectOf(b);
        const gx = Math.max(0, Math.max(ra.left - rb.right, rb.left - ra.right));
        const gy = Math.max(0, Math.max(ra.top - rb.bottom, rb.top - ra.bottom));
        minGap = Math.min(minGap, Math.hypot(gx, gy));
      }
    }
    expect(minGap).toBeLessThan(40);
    expect(layout.height).toBeLessThan(260);
  });

  it("stays crossing-free across fixed-seed size jitter and source-order shuffles", () => {
    let seed = 1337;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const baseNodes: OrganicNodeInput[] = [
      { id: "B", width: 86, height: 27, shape: "box" },
      { id: "P", width: 77, height: 25, shape: "hexagon" },
      { id: "RL", width: 75, height: 27, shape: "box" },
      { id: "D", width: 124, height: 25, shape: "hexagon" },
      { id: "PR", width: 75, height: 27, shape: "box" },
      { id: "RP", width: 75, height: 27, shape: "box" },
      { id: "M", width: 58, height: 27, shape: "box" },
      { id: "C", width: 60, height: 27, shape: "box" },
      { id: "X", width: 111, height: 27, shape: "box" },
      { id: "L", width: 123, height: 42, shape: "box" },
    ];
    const baseEdges: OrganicEdgeInput[] = [
      { id: "e0", source: "B", target: "P" },
      { id: "e1", source: "P", target: "RL", labelWidth: 22, labelHeight: 15 },
      { id: "e2", source: "RL", target: "L" },
      { id: "e3", source: "L", target: "D" },
      { id: "e4", source: "P", target: "PR", labelWidth: 19, labelHeight: 15 },
      { id: "e5", source: "PR", target: "RP" },
      { id: "e6", source: "RP", target: "M" },
      { id: "e7", source: "M", target: "D" },
      { id: "e8", source: "D", target: "C", labelWidth: 19, labelHeight: 15 },
      { id: "e9", source: "D", target: "X", labelWidth: 22, labelHeight: 15 },
      { id: "e10", source: "X", target: "C" },
    ];
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      Math.max(a.x, b.x) >= Math.min(c.x, d.x) &&
      Math.max(c.x, d.x) >= Math.min(a.x, b.x) &&
      Math.max(a.y, b.y) >= Math.min(c.y, d.y) &&
      Math.max(c.y, d.y) >= Math.min(a.y, b.y) &&
      turn(c, d, a) * turn(c, d, b) < 0 &&
      turn(a, b, c) * turn(a, b, d) < 0;

    for (let variant = 0; variant < 8; variant += 1) {
      let nodes = baseNodes.map((item) => ({
        ...item,
        width: Math.round(item.width * (0.88 + rand() * 0.24)),
        height: Math.round(item.height * (0.88 + rand() * 0.24)),
      }));
      let edges = [...baseEdges];
      if (variant >= 4) {
        nodes = [...nodes].sort(() => rand() - 0.5);
        edges = [...edges].sort(() => rand() - 0.5);
      }
      const layout = layoutOrganic({ nodes, edges, options: { direction: "TD" } });
      expect(overlaps(layout), `variant ${variant} overlaps`).toEqual([]);
      const endsById = new Map(edges.map((e) => [e.id, e]));
      let crossings = 0;
      for (let i = 0; i < layout.edges.length; i += 1) {
        const a = layout.edges[i]!;
        const ea = endsById.get(a.id)!;
        for (let j = i + 1; j < layout.edges.length; j += 1) {
          const b = layout.edges[j]!;
          const eb = endsById.get(b.id)!;
          if (
            ea.source === eb.source ||
            ea.source === eb.target ||
            ea.target === eb.source ||
            ea.target === eb.target
          ) {
            continue;
          }
          for (let ia = 1; ia < a.points.length; ia += 1) {
            for (let ib = 1; ib < b.points.length; ib += 1) {
              if (cross(a.points[ia - 1]!, a.points[ia]!, b.points[ib - 1]!, b.points[ib]!)) {
                crossings += 1;
              }
            }
          }
        }
      }
      expect(crossings, `variant ${variant} crossings`).toBe(0);
    }
  });

  it("flips a subgraph's contents when doing so removes cross-boundary crossings", () => {
    const input: OrganicInput = {
      nodes: [
        box("top", 90, 32),
        box("left", 90, 32),
        box("right", 90, 32),
        group("g"),
        box("b0", 90, 32, "g"),
        box("b1", 90, 32, "g"),
        box("b2", 90, 32, "g"),
        box("tail", 90, 32),
      ],
      edges: [
        { id: "e0", source: "top", target: "left" },
        { id: "e1", source: "top", target: "right" },
        { id: "i1", source: "b0", target: "b1" },
        { id: "i2", source: "b0", target: "b2" },
        { id: "x1", source: "left", target: "b2" },
        { id: "x2", source: "right", target: "b1" },
        { id: "x3", source: "b2", target: "tail" },
        { id: "x4", source: "left", target: "tail" },
      ],
      options: { direction: "TD" },
    };
    const layout = layoutOrganic(input);
    expect(overlaps(layout)).toEqual([]);
    const endsById = new Map(input.edges.map((e) => [e.id, e]));
    const turn = (a: Point, b: Point, c: Point) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
    const cross = (a: Point, b: Point, c: Point, d: Point) =>
      Math.max(a.x, b.x) >= Math.min(c.x, d.x) &&
      Math.max(c.x, d.x) >= Math.min(a.x, b.x) &&
      Math.max(a.y, b.y) >= Math.min(c.y, d.y) &&
      Math.max(c.y, d.y) >= Math.min(a.y, b.y) &&
      turn(c, d, a) * turn(c, d, b) < 0 &&
      turn(a, b, c) * turn(a, b, d) < 0;
    let crossings = 0;
    for (let i = 0; i < layout.edges.length; i += 1) {
      const a = layout.edges[i]!;
      const ea = endsById.get(a.id)!;
      for (let j = i + 1; j < layout.edges.length; j += 1) {
        const b = layout.edges[j]!;
        const eb = endsById.get(b.id)!;
        if (
          ea.source === eb.source ||
          ea.source === eb.target ||
          ea.target === eb.source ||
          ea.target === eb.target
        ) {
          continue;
        }
        for (let ia = 1; ia < a.points.length; ia += 1) {
          for (let ib = 1; ib < b.points.length; ib += 1) {
            if (cross(a.points[ia - 1]!, a.points[ia]!, b.points[ib - 1]!, b.points[ib]!)) {
              crossings += 1;
            }
          }
        }
      }
    }
    expect(crossings).toBe(0);
  });

  it("curves an incoming edge clear of a subgraph's top title", () => {
    const boxes: PlacedBox[] = [
      {
        id: "top",
        x: 100,
        y: 20,
        width: 80,
        height: 30,
        shape: "box",
        isGroup: false,
        parentId: null,
      },
      {
        id: "g",
        x: 100,
        y: 140,
        width: 120,
        height: 110,
        shape: "box",
        isGroup: true,
        parentId: null,
        title: { width: 50, height: 16 },
      },
      {
        id: "inner",
        x: 100,
        y: 140,
        width: 80,
        height: 30,
        shape: "box",
        isGroup: false,
        parentId: "g",
      },
    ];
    const routed = routeOrganicEdges(boxes, [{ id: "e", source: "top", target: "inner" }]);
    const inner = routed[0]?.points.slice(1, -1) ?? [];
    const titleRect: Rect = { left: 75, right: 125, top: 89, bottom: 105 };
    const hit = inner.some((pt, at) => {
      const next = inner[at + 1];
      return next !== undefined && hitsRect(pt, next, titleRect);
    });
    expect(hit).toBe(false);
  });
});
