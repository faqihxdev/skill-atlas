import { describe, expect, it } from "vitest";
import type { Atlas, AtlasEdge, AtlasNode, SkillNode } from "../src/shared/atlas.ts";
import {
  linkShape,
  portLayout,
  shapeIntersectsRect,
  type Rect,
  type Shape,
} from "../src/web/features/graph/linkShape.ts";
import {
  buildVisualEdges,
  buildVisualNodes,
  linksFrom,
  type LinkEnd,
  type VisualEdge,
} from "../src/web/features/graph/model.ts";
import type { Box } from "../src/web/shared/hooks/useAnimatedBoxes.ts";
import { buildIndex } from "../src/web/shared/utils/atlasIndex.ts";

const SKILL: LinkEnd = { kind: "skill", hue: "skill", w: 248, h: 40 };
const STROKE_WIDTH = 1.6;
const PORT_RADIUS = 3;

/** Samples points along an SVG path composed of `M`, `L` and `C` commands. */
function sample(path: string): { x: number; y: number }[] {
  const tokens = path.match(/[MLC]|-?\d+(?:\.\d+)?/g) ?? [];
  const points: { x: number; y: number }[] = [];
  let at = 0;
  let cx = 0;
  let cy = 0;
  while (at < tokens.length) {
    const command = tokens[at++];
    if (command === "M") {
      cx = Number(tokens[at++]);
      cy = Number(tokens[at++]);
      points.push({ x: cx, y: cy });
    } else if (command === "L") {
      const nx = Number(tokens[at++]);
      const ny = Number(tokens[at++]);
      for (let step = 1; step <= 40; step += 1) {
        const t = step / 40;
        points.push({ x: cx + (nx - cx) * t, y: cy + (ny - cy) * t });
      }
      cx = nx;
      cy = ny;
    } else if (command === "C") {
      const x1 = Number(tokens[at++]);
      const y1 = Number(tokens[at++]);
      const x2 = Number(tokens[at++]);
      const y2 = Number(tokens[at++]);
      const nx = Number(tokens[at++]);
      const ny = Number(tokens[at++]);
      for (let step = 1; step <= 120; step += 1) {
        const t = step / 120;
        const u = 1 - t;
        const mix = (a: number, b: number, c: number, d: number) =>
          u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
        points.push({ x: mix(cx, x1, x2, nx), y: mix(cy, y1, y2, ny) });
      }
      cx = nx;
      cy = ny;
    }
  }
  return points;
}

/** Lays out active ports for `links` between `boxes`, then shapes each link. */
function mapOf(
  boxes: Record<string, Box>,
  links: [string, string][],
): (source: string, target: string) => Shape {
  const box = (id: string) => {
    const found = boxes[id] ?? { x: 0, y: 0, h: 40 };
    return found.w === undefined ? { ...found, w: SKILL.w } : found;
  };
  const cardBoxes = new Map(Object.keys(boxes).map((id) => [id, box(id)]));
  const ports = portLayout(
    links.map(([sourceId, targetId]) => ({
      sourceId,
      source: SKILL,
      sourceBox: box(sourceId),
      targetId,
      target: SKILL,
      targetBox: box(targetId),
    })),
    cardBoxes,
  );
  return (source, target) =>
    linkShape(SKILL, box(source), source, SKILL, box(target), target, ports);
}

function shapeBetween(source: Box, target: Box) {
  return mapOf({ a: source, b: target }, [["a", "b"]])("a", "b");
}

function skillNode(name: string, visibility: SkillNode["visibility"] = {}): AtlasNode {
  return {
    id: `skill:${name}`,
    kind: "skill",
    name,
    path: `C:/fake/${name}/SKILL.md`,
    description: name,
    frontmatter: {},
    userInvoked: false,
    linkTarget: null,
    registry: null,
    group: null,
    macSynced: false,
    visibility,
    files: [
      {
        path: "SKILL.md",
        abs: `C:/fake/${name}/SKILL.md`,
        kind: "skill",
        bytes: 10,
        lines: 1,
        tokens: 2,
        modifiedAt: "2026-12-24T00:00:00Z",
      },
    ],
    bytes: 10,
    skillTokens: 2,
    descriptionTokens: 1,
    lastDated: null,
    modifiedAt: "2026-12-24T00:00:00Z",
  };
}

describe("links between cards", () => {
  it("collapses mutual and mixed-kind edges between two cards into one undirected visual edge", () => {
    const nodes: AtlasNode[] = [skillNode("alpha"), skillNode("beta"), skillNode("gamma")];
    const edges: AtlasEdge[] = [
      {
        id: "e1",
        source: "skill:alpha",
        target: "skill:beta",
        kind: "references",
        explicit: true,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 1, text: "beta" }],
      },
      {
        id: "e2",
        source: "skill:beta",
        target: "skill:alpha",
        kind: "references",
        explicit: false,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 2, text: "alpha" }],
      },
      {
        id: "e3",
        source: "skill:alpha",
        target: "skill:gamma",
        kind: "references",
        explicit: false,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 3, text: "gamma" }],
      },
    ];
    const atlas: Atlas = {
      generatedAt: "2026-12-24T00:00:00Z",
      damagedCopy: null,
      home: "C:/fake",
      agentsRoot: "C:/fake/.agents",
      nodes,
      edges,
      findings: [],
    };
    const index = buildIndex(atlas);
    const visualNodes = buildVisualNodes(index, new Map());
    const byId = new Map(visualNodes.map((n) => [n.id, n]));
    const visualEdges = buildVisualEdges(index, byId, { lens: null, folded: new Map() });
    expect(visualEdges).toEqual([
      {
        id: "skill:alpha|skill:beta",
        source: "skill:alpha",
        target: "skill:beta",
        structural: false,
      },
      {
        id: "skill:alpha|skill:gamma",
        source: "skill:alpha",
        target: "skill:gamma",
        structural: false,
      },
    ]);
  });

  it("drops lens-excluded links before collapsing folded groups", () => {
    const nodes: AtlasNode[] = [
      skillNode("alpha", { claude: "auto" }),
      skillNode("delta", { claude: "missing" }),
      skillNode("epsilon", { claude: "auto" }),
      skillNode("zeta", { claude: "auto" }),
    ];
    const edges: AtlasEdge[] = [
      {
        id: "e1",
        source: "skill:alpha",
        target: "skill:delta",
        kind: "references",
        explicit: true,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 1, text: "delta" }],
      },
      {
        id: "e2",
        source: "skill:delta",
        target: "skill:zeta",
        kind: "references",
        explicit: true,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 1, text: "zeta" }],
      },
      {
        id: "e3",
        source: "skill:alpha",
        target: "skill:epsilon",
        kind: "references",
        explicit: true,
        sourceFile: "SKILL.md",
        targetFile: null,
        evidence: [{ file: "SKILL.md", line: 2, text: "epsilon" }],
      },
    ];
    const index = buildIndex({
      generatedAt: "2026-12-24T00:00:00Z",
      damagedCopy: null,
      home: "C:/fake",
      agentsRoot: "C:/fake/.agents",
      nodes,
      edges,
      findings: [],
    });
    const folded = new Map([
      ["skill:delta", "group:research"],
      ["skill:epsilon", "group:research"],
    ]);
    const visualNodes = buildVisualNodes(index, folded);
    const byId = new Map(visualNodes.map((n) => [n.id, n]));
    const claudeEdges = buildVisualEdges(index, byId, { lens: "claude", folded });
    expect(claudeEdges).toEqual([
      {
        id: "group:research|skill:alpha",
        source: "group:research",
        target: "skill:alpha",
        structural: false,
      },
    ]);
    // Without the alpha -> epsilon link, folding the mixed group must emit no link at all.
    const excludedOnlyIndex = buildIndex({
      generatedAt: "2026-12-24T00:00:00Z",
      damagedCopy: null,
      home: "C:/fake",
      agentsRoot: "C:/fake/.agents",
      nodes,
      edges: edges.slice(0, 2),
      findings: [],
    });
    expect(buildVisualEdges(excludedOnlyIndex, byId, { lens: "claude", folded })).toEqual([]);
  });

  it("keeps the wiring of every card, except under a lens", () => {
    const nodes: AtlasNode[] = [
      skillNode("alpha", { claude: "auto" }),
      skillNode("beta", { claude: "auto" }),
    ];
    const index = buildIndex({
      generatedAt: "2026-12-24T00:00:00Z",
      damagedCopy: null,
      home: "C:/fake",
      agentsRoot: "C:/fake/.agents",
      nodes,
      edges: [
        {
          id: "e1",
          source: "skill:alpha",
          target: "skill:beta",
          kind: "lists",
          explicit: true,
          sourceFile: "SKILL.md",
          targetFile: null,
          evidence: [{ file: "SKILL.md", line: 1, text: "beta" }],
        },
      ],
      findings: [],
    });
    const folded = new Map<string, string>();
    const byId = new Map(buildVisualNodes(index, folded).map((n) => [n.id, n]));
    expect(buildVisualEdges(index, byId, { lens: null, folded })).toEqual([
      {
        id: "skill:alpha|skill:beta",
        source: "skill:alpha",
        target: "skill:beta",
        structural: true,
      },
    ]);
    expect(buildVisualEdges(index, byId, { lens: "claude", folded })).toEqual([]);
  });

  describe("of a hub", () => {
    const HUB = "skill:z-hub";
    /** Skills `a00`, `a01`… fill group A, then group B, four to a group. */
    const groupOf = new Map([
      ...Array.from({ length: 8 }, (_, at): [string, string] => [
        `skill:a0${at}`,
        at < 4 ? "group:a" : "group:b",
      ]),
      ["skill:mate", "group:hub"],
      [HUB, "group:hub"],
    ]);
    const others = [...groupOf.keys()].filter((id) => id !== HUB);
    const edgesTo = (count: number): VisualEdge[] =>
      [...others, ...Array.from({ length: count - others.length }, (_, at) => `mcp:m${at}`)].map(
        (other) => ({
          id: `${other}|${HUB}`,
          source: other,
          target: HUB,
          structural: other === "skill:a00" || other.startsWith("mcp:"),
        }),
      );

    it("draws every link on its own up to 10, and none of another card's", () => {
      const links = linksFrom(HUB, [...edgesTo(10), ...edgesTo(9).map(() => stray)], groupOf);
      expect(links).toHaveLength(10);
      expect(links.every((link) => link.source === HUB)).toBe(true);
      expect(links.map((link) => link.target)).toContain("skill:a00");
    });

    it("joins those into each other group past 10, and keeps the rest", () => {
      const links = linksFrom(HUB, edgesTo(11), groupOf);
      const targets = links.map((link) => link.target);
      expect(targets).toEqual(["group:a", "group:b", "skill:mate", "mcp:m0", "mcp:m1"]);
      expect(new Set(links.map((link) => link.id)).size).toBe(links.length);
      // Wiring only while every link it stands for is.
      expect(links.find((link) => link.target === "group:a")?.structural).toBe(false);
    });

    it("keeps one or two links into a group on their own past 10", () => {
      const sparse = edgesTo(14).filter((edge) => !/a0[67]/.test(edge.source));
      const targets = linksFrom(HUB, sparse, groupOf).map((link) => link.target);
      expect(sparse).toHaveLength(12);
      expect(targets.slice(0, 4)).toEqual(["group:a", "skill:a04", "skill:a05", "skill:mate"]);
    });

    const stray: VisualEdge = {
      id: "skill:a00|skill:a01",
      source: "skill:a00",
      target: "skill:a01",
      structural: false,
    };
  });

  it("joins side-by-side cards in a group with one straight level line directly between card edges", () => {
    const shape = shapeBetween({ x: 0, y: 0, h: 40 }, { x: 280, y: 0, h: 40 });
    expect(shape.lit).toBe("M248,20 L280,20");
    expect(shape.out).toEqual({ x: 248, y: 20 });
    expect(shape.in).toEqual({ x: 280, y: 20 });
  });

  it("keeps steep curves monotonic in x without overshooting either card edge", () => {
    for (const gap of [24, 32, 46, 300]) {
      for (const dy of [15, 50, 230, 900]) {
        const shape = shapeBetween({ x: 0, y: 0, h: 40 }, { x: 248 + gap, y: dy, h: 40 });
        const points = sample(shape.lit);
        expect(points[0]).toEqual({ x: 248, y: 20 });
        expect(points.at(-1)).toEqual({ x: 248 + gap, y: 20 + dy });
        for (let at = 1; at < points.length; at += 1) {
          const point = points[at] ?? { x: 0, y: 0 };
          const before = points[at - 1] ?? point;
          expect(point.x).toBeGreaterThanOrEqual(before.x - 1e-6);
          expect(point.x).toBeGreaterThanOrEqual(248);
          expect(point.x).toBeLessThanOrEqual(248 + gap);
        }
      }
    }
  });

  it("routes same-column loops cleanly inside the right gutter without crossing into the neighbour column", () => {
    const shapeOf = mapOf(
      {
        top: { x: 0, y: 0, h: 40 },
        bottom: { x: 0, y: 200, h: 40 },
        neighbour: { x: 280, y: 0, h: 40 },
      },
      [["top", "bottom"]],
    );
    const loop = shapeOf("top", "bottom");
    for (const point of sample(loop.lit)) {
      expect(point.x).toBeLessThan(280 - PORT_RADIUS);
    }
  });

  it("loops from a card to the frame it stands in down the gutter on their left", () => {
    const shapeOf = mapOf(
      {
        // A frame reaches past its cards on both sides, further on the right.
        hub: { x: 12, y: 0, h: 40 },
        frame: { x: 0, y: 300, w: 652, h: 40 },
        files: { x: -230, y: 0, w: 192, h: 40 },
      },
      [["hub", "frame"]],
    );
    const loop = shapeOf("hub", "frame");
    expect(loop.out).toEqual({ x: 12, y: 20 });
    expect(loop.in.x).toBe(0);
    for (const point of sample(loop.lit)) {
      expect(point.x).toBeGreaterThan(-38 + PORT_RADIUS);
      expect(point.x).toBeLessThanOrEqual(12);
    }
  });

  it("draws wide facing links as one smooth cubic without sudden humps near the ends", () => {
    const shapeOf = mapOf(
      {
        far: { x: -500, y: -200, h: 40 },
        farBelow: { x: -500, y: 300, h: 40 },
        right: { x: 280, y: 0, h: 40 },
      },
      [
        ["far", "right"],
        ["farBelow", "right"],
      ],
    );
    for (const source of ["far", "farBelow"]) {
      const shape = shapeOf(source, "right");
      expect(shape.lit.match(/ C/g)).toHaveLength(1);
      const points = sample(shape.lit);
      const direction = Math.sign(shape.in.y - shape.out.y);
      for (let at = 1; at < points.length; at += 1) {
        const point = points[at] ?? { x: 0, y: 0 };
        const before = points[at - 1] ?? point;
        expect((point.y - before.y) * direction).toBeGreaterThanOrEqual(-1e-6);
      }
    }
  });

  it("keeps longer links clear of a close same-row neighbour's port dot with stroke widths", () => {
    const clearsDot = (path: string, dot: { x: number; y: number }) => {
      let minDist = Number.POSITIVE_INFINITY;
      for (const point of sample(path)) {
        minDist = Math.min(minDist, Math.hypot(point.x - dot.x, point.y - dot.y));
      }
      expect(minDist).toBeGreaterThanOrEqual(PORT_RADIUS + STROKE_WIDTH);
    };

    for (const dy of [-200, -50, 0, 50, 200]) {
      const rightGoing = mapOf(
        {
          left: { x: 0, y: 0, h: 40 },
          right: { x: 280, y: 0, h: 40 },
          far: { x: 600, y: dy, h: 40 },
        },
        [
          ["left", "right"],
          ["left", "far"],
        ],
      );
      clearsDot(rightGoing("left", "far").lit, rightGoing("left", "right").in);

      const leftGoing = mapOf(
        {
          far: { x: -600, y: dy, h: 40 },
          left: { x: 0, y: 0, h: 40 },
          right: { x: 280, y: 0, h: 40 },
        },
        [
          ["right", "left"],
          ["right", "far"],
        ],
      );
      clearsDot(leftGoing("right", "far").lit, leftGoing("right", "left").in);
    }
  });

  it("reports conservative bounds that enclose every sampled point and both endpoints", () => {
    const cases: Shape[] = [
      shapeBetween({ x: 0, y: 0, h: 40 }, { x: 280, y: 0, h: 40 }),
      shapeBetween({ x: 0, y: 0, h: 40 }, { x: 280, y: 220, h: 40 }),
      shapeBetween({ x: 0, y: 0, h: 40 }, { x: 360, y: 180, h: 40 }),
      shapeBetween({ x: 0, y: 0, h: 40 }, { x: 0, y: 220, h: 40 }),
    ];
    for (const shape of cases) {
      for (const point of [shape.out, shape.in, ...sample(shape.lit)]) {
        expect(point.x).toBeGreaterThanOrEqual(shape.bounds.minX - 1e-6);
        expect(point.x).toBeLessThanOrEqual(shape.bounds.maxX + 1e-6);
        expect(point.y).toBeGreaterThanOrEqual(shape.bounds.minY - 1e-6);
        expect(point.y).toBeLessThanOrEqual(shape.bounds.maxY + 1e-6);
      }
    }
  });

  describe("exact curve-vs-rect mask intersection", () => {
    const fadeRectFor = (box: Box): Rect => ({
      x: box.x - 6,
      y: box.y - 2,
      w: (box.w ?? SKILL.w) + 12,
      h: box.h + 4,
    });

    it("returns 0 hits for a curved gutter loop that avoids adjacent same-column and neighbour cards", () => {
      const boxes: Record<string, Box> = {
        top: { x: 0, y: 0, h: 40 },
        middle: { x: 0, y: 100, h: 40 },
        bottom: { x: 0, y: 200, h: 40 },
        neighbourTop: { x: 280, y: 0, h: 40 },
        neighbourMid: { x: 280, y: 100, h: 40 },
        neighbourBot: { x: 280, y: 200, h: 40 },
      };
      const loop = mapOf(boxes, [["top", "bottom"]])("top", "bottom");
      const nonEndpoints = Object.entries(boxes)
        .filter(([id]) => id !== "top" && id !== "bottom")
        .filter(([, box]) => shapeIntersectsRect(loop, fadeRectFor(box)))
        .map(([id]) => id);
      expect(nonEndpoints).toEqual([]);
    });

    it("returns only the exact cards crossed by a sweeping curve and skips uncrossed cards inside its AABB", () => {
      // Sweeps diagonally from top-left (x=0, y=0) to bottom-right (x=600, y=240).
      // The curve crosses `midCenter`, while `topRight` and `bottomLeft` sit inside the curve's
      // conservative AABB without the curve touching them.
      const boxes: Record<string, Box> = {
        src: { x: 0, y: 0, h: 40 },
        dst: { x: 600, y: 240, h: 40 },
        midCenter: { x: 300, y: 120, h: 40 },
        topRight: { x: 460, y: 0, h: 40 },
        bottomLeft: { x: 120, y: 220, h: 40 },
      };
      const curve = mapOf(boxes, [["src", "dst"]])("src", "dst");
      // Confirm both bystanders sit inside the coarse AABB that the old mask check included.
      for (const id of ["topRight", "bottomLeft"] as const) {
        const bystander = boxes[id];
        expect(bystander).toBeDefined();
        if (!bystander) continue;
        const rect = fadeRectFor(bystander);
        expect(rect.x < curve.bounds.maxX && rect.x + rect.w > curve.bounds.minX).toBe(true);
        expect(rect.y < curve.bounds.maxY && rect.y + rect.h > curve.bounds.minY).toBe(true);
      }
      const hits = Object.entries(boxes)
        .filter(([id]) => id !== "src" && id !== "dst")
        .filter(([, box]) => shapeIntersectsRect(curve, fadeRectFor(box)))
        .map(([id]) => id);
      expect(hits).toEqual(["midCenter"]);
    });

    it("excludes endpoint rects and respects the stroke padding around straight and channel curves", () => {
      const boxes: Record<string, Box> = {
        left: { x: 0, y: 0, h: 40 },
        right: { x: 280, y: 0, h: 40 },
      };
      const straight = mapOf(boxes, [["left", "right"]])("left", "right");
      const leftBox = boxes["left"];
      const rightBox = boxes["right"];
      expect(leftBox).toBeDefined();
      expect(rightBox).toBeDefined();
      if (!leftBox || !rightBox) return;
      // Endpoint rects themselves touch the line's endpoints, so callers filter by ownerId.
      expect(shapeIntersectsRect(straight, fadeRectFor(leftBox))).toBe(true);
      expect(shapeIntersectsRect(straight, fadeRectFor(rightBox))).toBe(true);
      const filtered = Object.entries(boxes)
        .filter(([id]) => id !== "left" && id !== "right")
        .filter(([, box]) => shapeIntersectsRect(straight, fadeRectFor(box)));
      expect(filtered).toEqual([]);

      // Straight segment lies along y = 20 from x = 248 to x = 280.
      expect(shapeIntersectsRect(straight, { x: 255, y: 21.5, w: 10, h: 10 })).toBe(true);
      expect(shapeIntersectsRect(straight, { x: 255, y: 23, w: 10, h: 10 })).toBe(false);
    });

    it("keeps accurate intersections near the bends of very long vertical edges", () => {
      // Produces M160,112 C340,112 340,8112 520,8112, which passes through (170.07, 120.55).
      const boxes: Record<string, Box> = {
        top: { x: 0, y: 92, w: 160, h: 40 },
        bottom: { x: 520, y: 8092, w: 160, h: 40 },
      };
      const tall = mapOf(boxes, [["top", "bottom"]])("top", "bottom");
      expect(shapeIntersectsRect(tall, { x: 170, y: 53, w: 172, h: 68 })).toBe(true);
    });
  });
});
