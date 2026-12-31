import { readFile } from "node:fs/promises";
import path from "node:path";
import type { InternalHelpers, LayoutData, LayoutLoaderDefinition, MermaidConfig } from "mermaid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { branchOf, diagramRoles, spreadPorts } from "../src/web/shared/ui/mermaidOrganic.ts";
import {
  dockEdgePoints,
  faceNormal,
  placeEdgeLabels,
} from "../src/web/shared/utils/organicLayout.ts";
import {
  addEdgeFlowStreaks,
  clearClusterTitles,
  clearFlowLabels,
  FLOWCHART_CSS,
  openArrowheads,
  stripSvgKeyframes,
} from "../src/web/shared/ui/mermaidRender.ts";
import { flattenPath } from "../src/web/shared/utils/svgPath.ts";

// Mermaid 12.4.1's point and circle markers, as `insertMarkers` writes them.
const pointEnd = (id: string, extra = "") =>
  `<marker id="${id}" class="marker flowchart-v2" viewBox="0 0 10 10" refX="5" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" class="arrowMarkerPath" style="stroke-width: 1; stroke-dasharray: 1, 0;"${extra}></path></marker>`;
const circleEnd = `<marker id="m_flowchart-v2-circleEnd" class="marker flowchart-v2" viewBox="0 0 10 10" refX="11" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto"><circle cx="5" cy="5" r="5" class="arrowMarkerPath" style="stroke-width: 1; stroke-dasharray: 1, 0;"></circle></marker>`;
const crossEnd = `<marker id="m_flowchart-v2-crossEnd" class="marker cross flowchart-v2" viewBox="0 0 11 11" refX="12" refY="5.2" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto"><path d="M 1,1 l 9,9 M 10,1 l -9,9" class="arrowMarkerPath" style="stroke-width: 2; stroke-dasharray: 1, 0;"></path></marker>`;

const pathOf = (svg: string) => /<path\b[^>]*>/.exec(svg)?.[0] ?? "";
const dOf = (svg: string) => /\bd="([^"]*)"/.exec(pathOf(svg))?.[1] ?? "";

describe("open arrowheads", () => {
  it("redraws a line's end as an open chevron stopping clear of the box outline", () => {
    const out = openArrowheads(`<svg><defs>${pointEnd("m_flowchart-v2-pointEnd")}</defs></svg>`);
    expect(out).toContain('id="m_flowchart-v2-pointEnd"');
    expect(out).toContain('class="marker flowchart-v2"');
    expect(out).toContain('refX="6"');
    expect(pathOf(out)).toContain("fill:none");
    expect(pathOf(out)).toContain("stroke-dasharray:none");
    // Two strokes that meet at x=7.6 (2.4 px short of the box edge at x=10), with no closing segment.
    expect(dOf(out)).toBe("M 5.5 6 L 7.6 6 M 2.6 3.4 L 7.6 6 L 2.6 8.6");
    expect(dOf(out)).not.toMatch(/z/i);
  });

  it("points a line's start back toward its own box, clear of its outline", () => {
    const start = pointEnd("m_flowchart-v2-pointStart").replace("M 0 0 L 10 5 L 0 10 z", "x");
    expect(dOf(openArrowheads(start))).toBe("M 6.5 6 L 4.4 6 M 9.4 3.4 L 4.4 6 L 9.4 8.6");
  });

  it("runs a stem through the 4 px the margin variants hide", () => {
    const end = openArrowheads(pointEnd("m_flowchart-v2-pointEnd-margin"));
    const start = openArrowheads(pointEnd("m_flowchart-v2-pointStart-margin"));
    expect(dOf(end)).toBe("M 1.5 6 L 7.6 6 M 2.6 3.4 L 7.6 6 L 2.6 8.6");
    expect(dOf(start)).toBe("M 10.5 6 L 4.4 6 M 9.4 3.4 L 4.4 6 L 9.4 8.6");
  });

  it("keeps the colour of an arrowhead cloned for a styled link", () => {
    const clone = pointEnd("m_flowchart-v2-pointEnd__ff0000", ' stroke="#ff0000" fill="#ff0000"');
    const out = openArrowheads(clone);
    expect(out).toContain('id="m_flowchart-v2-pointEnd__ff0000"');
    expect(pathOf(out)).toContain('stroke="#ff0000"');
    expect(pathOf(out)).not.toContain('fill="#ff0000"');
    expect(pathOf(out)).toContain("fill:none");
  });

  it("leaves circle and cross ends as Mermaid drew them", () => {
    expect(openArrowheads(circleEnd)).toBe(circleEnd);
    expect(openArrowheads(crossEnd)).toBe(crossEnd);
  });
});

describe("diagram flow streaks", () => {
  it("adds overlay streaks for single-direction arrows and skips bidirectional, undirected and invisible edges", () => {
    const svg =
      '<svg><g class="edgePaths">' +
      '<path d="M0,0L40,0" id="L_A_B_0" class="edge-thickness-normal edge-pattern-solid flowchart-link" marker-end="url(#m-pointEnd)"></path>' +
      '<path d="M0,10L40,10" id="L_B_A_0" class="edge-thickness-thick edge-pattern-solid flowchart-link" marker-start="url(#m-pointStart)"></path>' +
      '<path d="M0,20L40,20" id="L_A_C_0" class="edge-thickness-normal flowchart-link" marker-start="url(#m-pointStart)" marker-end="url(#m-pointEnd)"></path>' +
      '<path d="M0,30L40,30" id="L_A_D_0" class="edge-thickness-normal flowchart-link"></path>' +
      '<path d="M0,40L40,40" id="L_A_E_0" class="edge-thickness-invisible flowchart-link" marker-end="url(#m-pointEnd)"></path>' +
      '</g><g class="nodes"></g></svg>';
    const out = addEdgeFlowStreaks(svg);
    expect(out).toContain(
      '<g class="edgeFlow" aria-hidden="true">' +
        '<path d="M0,0L40,0" class="diagram-flow-streak" aria-hidden="true"></path>' +
        '<path d="M0,10L40,10" class="diagram-flow-streak diagram-flow-reverse diagram-flow-thick" aria-hidden="true"></path>' +
        '</g><g class="nodes">',
    );
    expect(out).not.toContain('d="M0,20L40,20" class="diagram-flow-streak');
    expect(out).not.toContain('d="M0,30L40,30" class="diagram-flow-streak');
    expect(out).not.toContain('d="M0,40L40,40" class="diagram-flow-streak');
  });

  it("leaves diagrams with no directed flowchart links unchanged", () => {
    const seq =
      '<svg><g class="edgePaths"><path d="M0,0L10,0" class="messageLine0"></path></g></svg>';
    expect(addEdgeFlowStreaks(seq)).toBe(seq);
  });
});

describe("cluster titles in Flow", () => {
  // Mermaid 12.4.1's Dagre drawing of the fixture's gamma-skill flowchart, trimmed to the parts
  // that place the "Release" title, the "yes" arrow into it and that arrow's label.
  const cluster = (titleX: number) =>
    `<g class="clusters"><g class="cluster" id="m-Release" data-look="classic"><rect style="" x="8" y="166.59375" width="142.53125" height="131.59375"></rect><g class="cluster-label" transform="translate(${titleX}, 170.59375)"><foreignObject width="36.9375" height="17.25"><div><span class="nodeLabel"><p>Release</p></span></div></foreignObject></g></g></g>`;
  const edges =
    '<g class="edgePaths"><path d="M166.21,120.237L151.719,128.192C137.228,136.148,108.247,152.058,93.756,163.118C79.266,174.177,79.266,180.385,79.266,184.49C79.266,188.594,79.266,190.594,79.266,191.594L79.266,192.594" id="m-L_Checks_Merge_0" class="flowchart-link" marker-end="url(#m-pointEnd)"></path><path d="M79.266,223.766L79.266,226.87C79.266,229.974,79.266,236.182,79.266,241.724L79.266,257.016" id="m-L_Merge_Watch_0" class="flowchart-link" marker-end="url(#m-pointEnd)"></path></g>';
  const labels =
    '<g class="edgeLabels"><g class="edgeLabel" transform="translate(79.265625, 167.96875)"><g class="label" data-id="L_Checks_Merge_0" transform="translate(-7.9296875, -8.625)"><foreignObject width="15.859375" height="17.25"><div><span class="edgeLabel"><p>yes</p></span></div></foreignObject></g></g></g>';
  const titleLeft = (svg: string) =>
    Number(/class="cluster-label" transform="translate\(([-\d.]+),/.exec(svg)?.[1]);

  it("slides a title off the arrow entering its subgraph and that arrow's label", () => {
    const out = clearClusterTitles(`<svg>${cluster(60.796875)}${edges}${labels}</svg>`);
    const left = titleLeft(out);
    const right = left + 36.9375;
    // The "yes" label spans x 71.3 to 87.2 and its arrow drops at x 79.3 through the title's row.
    expect(right).toBeLessThanOrEqual(71.3359375 - 4);
    expect(left).toBeGreaterThanOrEqual(8 + 6);
  });

  it("leaves a title that nothing crosses where Dagre put it", () => {
    const svg = `<svg>${cluster(60.796875)}<g class="edgePaths"><path d="M200,0L200,300" class="flowchart-link"></path></g></svg>`;
    expect(clearClusterTitles(svg)).toBe(svg);
  });

  it("clears a cluster title inside a nested translated root using its own local edges", () => {
    const nested = `<g class="root" transform="translate(300, 100)">${cluster(60)}<g class="edgePaths"><path d="M80,150L80,220" class="flowchart-link"></path></g></g>`;
    const svg = `<svg><g class="root"><g class="edgePaths"><path d="M10,150L10,220" class="flowchart-link"></path></g>${nested}</g></svg>`;
    const out = clearClusterTitles(svg);
    const movedX = titleLeft(out);
    expect(Number.isFinite(movedX)).toBe(true);
    // Title (width 36.9375) must clear the local edge at x=80 by ~4 px (allowing 0.001 px rounding).
    expect(movedX + 36.9375 <= 76.01 || movedX >= 83.99).toBe(true);
  });

  it("does not let outer root edges shift a nested root's cluster title onto its own local edge", () => {
    const nested = `<g class="root" transform="translate(300, 100)">${cluster(60)}<g class="edgePaths"><path d="M50,150L50,220" class="flowchart-link"></path></g></g>`;
    const svg = `<svg><g class="root"><g class="edgePaths"><path d="M80,150L80,220" class="flowchart-link"></path></g>${nested}</g></svg>`;
    // In the nested root's coordinates, the title at x=60 is already clear of its own edge at x=50;
    // the outer edge at x=80 belongs to a different coordinate system and must be ignored.
    expect(clearClusterTitles(svg)).toBe(svg);
  });
});

describe("diagram roles", () => {
  it("names decisions and stores by shape, then entries and ends by their edges", () => {
    const roles = diagramRoles(
      [
        { id: "start", shape: "stadium" },
        { id: "ask", shape: "diamond" },
        { id: "save", shape: "cylinder" },
        { id: "work", shape: "squareRect" },
        { id: "done", shape: "squareRect" },
        { id: "alone", shape: "squareRect" },
      ],
      [
        { start: "start", end: "ask" },
        { start: "ask", end: "work" },
        { start: "ask", end: "save" },
        { start: "work", end: "done" },
        { start: "work", end: "work" },
      ],
    );
    expect(Object.fromEntries(roles)).toEqual({
      start: "entry",
      ask: "decision",
      save: "data",
      work: "step",
      done: "terminal",
      alone: "step",
    });
  });

  it("counts an edge to or from a subgraph for every box inside it", () => {
    const roles = diagramRoles(
      [
        { id: "release", isGroup: true },
        { id: "merge", parentId: "release", shape: "squareRect" },
        { id: "watch", parentId: "release", shape: "squareRect" },
        { id: "draft", shape: "squareRect" },
      ],
      [{ start: "draft", end: "release" }],
    );
    expect(roles.get("draft")).toBe("entry");
    expect(roles.get("merge")).toBe("terminal");
    expect(roles.get("watch")).toBe("terminal");
    expect(roles.has("release")).toBe(false);
  });

  it("does not mark bidirectional or undirected endpoints as entries or terminals", () => {
    const roles = diagramRoles(
      [
        { id: "a", shape: "squareRect" },
        { id: "b", shape: "squareRect" },
        { id: "c", shape: "squareRect" },
        { id: "d", shape: "squareRect" },
      ],
      [
        { start: "a", end: "b", arrowTypeStart: "arrow_point", arrowTypeEnd: "arrow_point" },
        { start: "c", end: "d", arrowTypeStart: "none", arrowTypeEnd: "none" },
      ],
    );
    expect(Object.fromEntries(roles)).toEqual({
      a: "step",
      b: "step",
      c: "step",
      d: "step",
    });
  });

  it("leaves a box the author styled to the author's colours", () => {
    const roles = diagramRoles(
      [
        { id: "a", shape: "squareRect", cssStyles: ["fill:#fee"] },
        { id: "b", shape: "diamond", cssCompiledStyles: ["stroke:#c00"] },
        { id: "c", shape: "squareRect", cssStyles: [""], cssCompiledStyles: [] },
      ],
      [
        { start: "a", end: "b" },
        { start: "b", end: "c" },
      ],
    );
    expect(roles.has("a")).toBe(false);
    expect(roles.has("b")).toBe(false);
    expect(roles.get("c")).toBe("terminal");
  });
});

describe("branch labels", () => {
  it.each([
    ["yes", "yes"],
    ["No", "no"],
    ["yes, first or second round", "yes"],
    ["no: parallel or large", "no"],
    ["<b>no</b>, its own change", "no"],
    ["  YES  ", "yes"],
  ])("reads %j as %s", (label, branch) => {
    expect(branchOf(label)).toBe(branch);
  });

  it.each([
    "nope",
    "not yet",
    "no-op",
    "No. 1",
    "yes/no",
    "yes / no",
    "yesterday",
    "maybe",
    "",
    "question",
  ])("reads %j as no branch", (label) => {
    expect(branchOf(label)).toBeNull();
  });

  it("reads a missing label as no branch", () => {
    expect(branchOf(undefined)).toBeNull();
    expect(branchOf(42)).toBeNull();
  });
});

describe("edge docking", () => {
  it("steers shallow arrivals within 28 degrees of the target face normal", () => {
    const start = { x: 0, y: 0, width: 100, height: 40, shape: "box" as const };
    const target = { x: 180, y: 60, width: 140, height: 28, shape: "hexagon" as const };
    const raw = [
      { x: start.x, y: start.y },
      { x: 90, y: 20 },
      { x: 150, y: 36 },
      { x: target.x, y: target.y },
    ];
    const docked = dockEdgePoints(
      raw,
      start,
      target,
      { x: 50, y: 12 },
      // Border point on the flat top edge of the wide hexagon.
      { x: 145, y: 46 },
      false,
      true,
    );
    const guide = docked.at(-2);
    const hit = docked.at(-1);
    expect(guide).toBeDefined();
    expect(hit).toBeDefined();
    if (!guide || !hit) return;
    const dx = guide.x - hit.x;
    const dy = guide.y - hit.y;
    const dist = Math.hypot(dx, dy);
    expect(dist).toBeGreaterThanOrEqual(7);
    const normal = faceNormal(target, hit);
    const angleDeg = (Math.acos((dx / dist) * normal.x + (dy / dist) * normal.y) * 180) / Math.PI;
    expect(angleDeg).toBeLessThanOrEqual(28.5);
  });

  it("spreads crowded ports on the same face apart in non-crossing order", () => {
    const box = { x: 200, y: 100, width: 120, height: 60, shape: "box" as const };
    const spread = spreadPorts([
      { nodeId: "k", box, isCylinder: true, hit: { x: 140, y: 88 }, guide: { x: 0, y: 20 } },
      { nodeId: "k", box, isCylinder: true, hit: { x: 140, y: 90 }, guide: { x: 0, y: 180 } },
    ]);
    const [top, bottom] = spread;
    expect(top).toBeDefined();
    expect(bottom).toBeDefined();
    if (!top || !bottom) return;
    expect(top.x).toBe(140);
    expect(bottom.x).toBe(140);
    expect(bottom.y - top.y).toBeGreaterThanOrEqual(13.9);
    expect(top.y).toBeGreaterThanOrEqual(box.y - box.height / 2 + 14);
    expect(bottom.y).toBeLessThanOrEqual(box.y + box.height / 2 - 12);
  });

  it("keeps a docked curve outside the start face when clamping the arrival angle", () => {
    const start = { x: 324, y: 24, width: 136, height: 25, shape: "hexagon" as const };
    const target = { x: 66, y: 130, width: 132, height: 42, shape: "box" as const };
    const startHit = { x: 290, y: 11.5 };
    const endHit = { x: 82, y: 109 };
    const docked = dockEdgePoints(
      [
        { x: start.x, y: start.y },
        { x: 260, y: 2 },
        { x: 170, y: 28 },
        { x: 105, y: 80 },
        { x: target.x, y: target.y },
      ],
      start,
      target,
      startHit,
      endHit,
      false,
      true,
    );
    const firstControl = docked[1];
    expect(firstControl).toBeDefined();
    if (!firstControl) return;
    const startNormal = faceNormal(start, startHit);
    const outwardDot =
      (firstControl.x - startHit.x) * startNormal.x + (firstControl.y - startHit.y) * startNormal.y;
    expect(outwardDot).toBeGreaterThan(0);
  });
});

describe("edge label pill", () => {
  const block = (css: string, selector: RegExp) =>
    new RegExp(`${selector.source}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  const pixels = (value: string) =>
    [...value.matchAll(/([\d.]+)px/g)].map((match) => Number(match[1]));

  it("hugs its text in a rounded pill Mermaid measures before laying out", () => {
    const rules = block(FLOWCHART_CSS, /\.edgeLabel \.labelBkg/);
    const lineHeight = Number(/line-height:\s*([\d.]+)/.exec(rules)?.[1]);
    expect(lineHeight).toBeGreaterThanOrEqual(1.15);
    expect(lineHeight).toBeLessThanOrEqual(1.2);
    const padding = pixels(/padding:([^;]*)/.exec(rules)?.[1] ?? "");
    expect(padding.length).toBeGreaterThan(0);
    for (const value of padding) expect(value).toBeLessThanOrEqual(3);
    const radius = pixels(/border-radius:([^;]*)/.exec(rules)?.[1] ?? "");
    expect(radius).toHaveLength(1);
    expect(radius[0]).toBeGreaterThanOrEqual(3);
    expect(radius[0]).toBeLessThanOrEqual(4);
  });

  it("paints one pill of the diagram's own surface, with no square patch behind the words", async () => {
    const css = await readFile(
      path.join(import.meta.dirname, "../src/web/shared/styles.css"),
      "utf8",
    );
    const pill = block(css, /\.edgeLabel\s+\.labelBkg/);
    expect(pill).toMatch(
      /background-color:\s*var\(--scroll-cue-bg, var\(--color-canvas\)\) !important/,
    );
    const words = block(css, /\.edgeLabel\s+:is\(span, p\)/);
    expect(words).toMatch(/background-color:\s*transparent !important/);
  });
});

describe("hoisted Mermaid keyframes", () => {
  it("strips Mermaid's built-in keyframes from SVG style tags while keeping other rules and labels", () => {
    const svg =
      '<svg id="mermaid-1"><style>' +
      "#mermaid-1{font-family:inherit;}" +
      "@keyframes edge-animation-frame{from{stroke-dashoffset:0;}}" +
      "@keyframes dash{to{stroke-dashoffset:0;}}" +
      "@-webkit-keyframes dash{to{stroke-dashoffset:0;}}" +
      '@keyframes "edge-animation-frame" { from { stroke-dashoffset: 0; } }' +
      "#mermaid-1 .edge-animation-slow{animation:dash 50s linear infinite;}" +
      "/* @keyframes dash{to{stroke-dashoffset:0;}} */" +
      "@keyframes custom-pulse{from{opacity:0;}to{opacity:1;}}" +
      "</style>" +
      '<g class="node"><foreignObject><div>@keyframes dash{to{stroke-dashoffset:0;}}</div></foreignObject></g></svg>';
    const out = stripSvgKeyframes(svg);
    expect(out).toBe(
      '<svg id="mermaid-1"><style>' +
        "#mermaid-1{font-family:inherit;}" +
        "#mermaid-1 .edge-animation-slow{animation:dash 50s linear infinite;}" +
        "/* @keyframes dash{to{stroke-dashoffset:0;}} */" +
        "@keyframes custom-pulse{from{opacity:0;}to{opacity:1;}}" +
        "</style>" +
        '<g class="node"><foreignObject><div>@keyframes dash{to{stroke-dashoffset:0;}}</div></foreignObject></g></svg>',
    );
  });

  it("drops a style tag completely when only hoisted keyframes remain", () => {
    const svg = "<svg><style>@keyframes dash{to{stroke-dashoffset:0;}}</style><g></g></svg>";
    expect(stripSvgKeyframes(svg)).toBe("<svg><g></g></svg>");
  });

  it("declares edge-animation-frame and dash once in styles.css", async () => {
    const css = await readFile(
      path.join(import.meta.dirname, "../src/web/shared/styles.css"),
      "utf8",
    );
    expect(css).toMatch(
      /@keyframes\s+edge-animation-frame\s*\{\s*from\s*\{\s*stroke-dashoffset:\s*0;\s*\}\s*\}/,
    );
    expect(css).toMatch(/@keyframes\s+dash\s*\{\s*to\s*\{\s*stroke-dashoffset:\s*0;\s*\}\s*\}/);
  });
});

describe("renderMermaid initialize and single-parse behavior", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock("mermaid");
    vi.doUnmock("../src/web/shared/api/report.ts");
    vi.resetModules();
  });

  const sampleSvg = (id: string) =>
    `<svg id="${id}"><style>#${id}{fill:#fff;}@keyframes edge-animation-frame{from{stroke-dashoffset:0;}}@keyframes dash{to{stroke-dashoffset:0;}}</style><g class="nodes"></g></svg>`;

  async function setupRenderMocks() {
    vi.resetModules();
    let activeLayout: string | undefined;
    let organicLoader: LayoutLoaderDefinition | undefined;
    const initialize = vi.fn<(config: MermaidConfig) => void>((config) => {
      activeLayout = config.layout;
    });
    const parse = vi.fn<() => Promise<undefined>>(async () => undefined);
    const render = vi.fn<(id: string) => Promise<{ svg: string }>>(async (id) => ({
      svg: sampleSvg(id),
    }));
    const registerLayoutLoaders = vi.fn<(loaders: LayoutLoaderDefinition[]) => void>((loaders) => {
      organicLoader = loaders.find((entry) => entry.name === "organic");
    });
    const reportError = vi.fn<(operation: string, error: unknown) => void>();

    vi.doMock("mermaid", () => ({
      default: { initialize, parse, render, registerLayoutLoaders },
    }));
    vi.doMock("../src/web/shared/api/report.ts", () => ({ reportError }));

    const { renderMermaid } = await import("../src/web/shared/ui/mermaidRender.ts");
    return {
      renderMermaid,
      initialize,
      parse,
      render,
      reportError,
      activeLayout: () => activeLayout,
      organicLoader: () => organicLoader,
    };
  }

  it("initializes once per config signature, skips pre-parse, and strips keyframes from rendered SVG", async () => {
    const { renderMermaid, initialize, parse, render } = await setupRenderMocks();

    const first = await renderMermaid("flowchart TD\nA --> B", false, "organic");
    expect(first.layout).toBe("organic");
    expect(first.svg).not.toMatch(/@keyframes/i);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenLastCalledWith(
      expect.objectContaining({ layout: "organic", suppressErrorRendering: true }),
    );
    expect(parse).toHaveBeenCalledTimes(0);
    expect(render).toHaveBeenCalledTimes(1);

    // Same (light, horizontal, engine, flowchart) signature reuses the existing Mermaid config.
    await renderMermaid("flowchart TD\nC --> D", false, "organic");
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(0);
    expect(render).toHaveBeenCalledTimes(2);

    // Each axis of the config signature triggers a fresh initialize.
    await renderMermaid("flowchart LR\nA --> B", false, "organic");
    expect(initialize).toHaveBeenCalledTimes(2);

    await renderMermaid("flowchart LR\nA --> B", true, "organic");
    expect(initialize).toHaveBeenCalledTimes(3);

    await renderMermaid("flowchart LR\nA --> B", true, "dagre");
    expect(initialize).toHaveBeenCalledTimes(4);

    await renderMermaid("sequenceDiagram\nA->>B: hi", true, "dagre");
    expect(initialize).toHaveBeenCalledTimes(5);
    expect(parse).toHaveBeenCalledTimes(0);
  });

  it("rejects syntax errors without calling parse, reportError, or falling back to dagre", async () => {
    const { renderMermaid, initialize, parse, render, reportError } = await setupRenderMocks();
    render.mockRejectedValueOnce(new Error("Syntax error in text"));

    await expect(renderMermaid("flowchart TD\nA --> --> B", false, "organic")).rejects.toThrow(
      "Syntax error in text",
    );
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(parse).toHaveBeenCalledTimes(0);
    expect(render).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("reports and falls back to dagre only when the organic layout fails after parsing", async () => {
    const { renderMermaid, initialize, parse, render, reportError, activeLayout, organicLoader } =
      await setupRenderMocks();
    const layoutError = new Error("organic layout exploded");
    render.mockImplementation(async (id: string) => {
      if (activeLayout() === "organic") {
        const loader = organicLoader();
        if (!loader) throw new Error("organic layout loader was not registered");
        const engine = await loader.loader();
        const svgStub = { select: () => ({}) } as unknown as Parameters<typeof engine.render>[1];
        const helpersStub = {
          insertMarkers: () => {
            throw layoutError;
          },
        } as unknown as InternalHelpers;
        await engine.render(
          {
            nodes: [],
            edges: [],
            markers: [],
            type: "flowchart-v2",
            diagramId: id,
          } as unknown as LayoutData,
          svgStub,
          helpersStub,
        );
      }
      return { svg: sampleSvg(id) };
    });

    const drawing = await renderMermaid("flowchart TD\nA --> B", false, "organic");
    expect(drawing.layout).toBe("dagre");
    expect(drawing.svg).not.toMatch(/@keyframes/i);
    expect(parse).toHaveBeenCalledTimes(0);
    expect(render).toHaveBeenCalledTimes(2);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError).toHaveBeenCalledWith("mermaid-organic-layout", layoutError);
  });

  it("preloadMermaid warms the dynamic imports once and shares them with renderMermaid", async () => {
    const { renderMermaid, initialize, render } = await setupRenderMocks();
    const { loadMermaidModules, preloadMermaid } =
      await import("../src/web/shared/ui/mermaidPreload.ts");

    const first = loadMermaidModules();
    const second = loadMermaidModules();
    expect(first).toBe(second);
    await preloadMermaid();

    const drawing = await renderMermaid("flowchart TD\nA --> B", false, "organic");
    expect(drawing.layout).toBe("organic");
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
  });

  it("batches node and edge-label inserts before measurement reads and defers role/branch attributes", async () => {
    class FakeHTMLElement {
      constructor(readonly id: string) {}
      getBoundingClientRect() {
        events.push(`divBcr:${this.id}`);
        return { width: 115 };
      }
    }
    vi.stubGlobal("HTMLElement", FakeHTMLElement);
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("document", {
      createRange: () => {
        let current: { lines: { top: number; bottom: number; left: number; right: number }[] } = {
          lines: [],
        };
        return {
          selectNodeContents: (node: typeof current) => {
            current = node;
          },
          getClientRects: () => current.lines,
        };
      },
      createTreeWalker: (div: FakeHTMLElement) => {
        let done = false;
        return {
          nextNode: () => {
            if (done) return null;
            done = true;
            // Make node B wrap across two shorter lines so Pass 2 re-inserts only B.
            if (div.id === "B:initial") {
              return {
                lines: [
                  { top: 0, bottom: 14, left: 0, right: 80, width: 80, height: 14 },
                  { top: 16, bottom: 30, left: 0, right: 72, width: 72, height: 14 },
                ],
              };
            }
            return { lines: [{ top: 0, bottom: 14, left: 0, right: 60, width: 60, height: 14 }] };
          },
        };
      },
    });

    const { renderMermaid, activeLayout, organicLoader } = await setupRenderMocks();
    const events: string[] = [];
    const appliedRoles = new Map<string, string>();
    const appliedBranches = new Map<string, string>();

    const makeElement = (
      kind: string,
      id: string,
      width: number,
      height: number,
      tag = "initial",
    ) => {
      const attrs = new Map<string, string>();
      const fakeDiv = new FakeHTMLElement(`${id}:${tag}`);
      const domNode = {
        tagName: "g",
        querySelector: (selector: string) =>
          selector === ".label foreignObject > div" ? fakeDiv : null,
        getBBox: () => {
          events.push(`bbox:${kind}:${id}:${tag}`);
          return { width, height };
        },
        closest: (selector: string) =>
          selector === "g.edgeLabel"
            ? {
                setAttribute: (name: string, value: string) => {
                  events.push(`attr:${kind}:${id}:${name}`);
                  if (name === "data-branch") appliedBranches.set(id, value);
                },
              }
            : null,
      };
      return {
        node: () => domNode,
        attr: (name: string, value?: string) => {
          if (value !== undefined) {
            events.push(`attr:${kind}:${id}:${name}`);
            attrs.set(name, value);
            if (name === "data-diagram-role") appliedRoles.set(id, value);
          }
          return attrs.get(name);
        },
        remove: () => {
          events.push(`remove:${kind}:${id}`);
        },
      };
    };

    const makeGroup = () => {
      const children: { tagName: string; getAttribute: (name: string) => string | null }[] = [];
      const group = {
        insert: () => makeGroup(),
        attr: () => group,
        remove: () => {
          events.push("remove:scratch");
        },
        node: () => ({
          get childElementCount() {
            return children.length;
          },
          children,
        }),
      };
      return group;
    };

    // Register organic loader via a warm call, then invoke its render directly with instrumented helpers.
    await renderMermaid("flowchart TD\nA --> B", false, "dagre");
    const loader = organicLoader();
    expect(loader).toBeDefined();
    expect(activeLayout()).toBe("dagre");
    if (!loader) return;
    const engine = await loader.loader();

    const data = {
      nodes: [
        { id: "A", shape: "stadium", label: "Start", isGroup: false },
        { id: "B", shape: "diamond", label: "Ok?", isGroup: false },
        { id: "C", shape: "squareRect", label: "Done", isGroup: false, parentId: "G1" },
        { id: "G1", shape: "rect", label: "Group", isGroup: true },
      ],
      edges: [
        { id: "e0", start: "A", end: "B", label: "", arrowTypeEnd: "arrow_point" },
        { id: "e1", start: "B", end: "C", label: "yes", arrowTypeEnd: "arrow_point" },
      ],
      markers: [],
      type: "flowchart-v2",
      diagramId: "m-batch",
      direction: "TB",
      config: { flowchart: { wrappingWidth: 115 } },
    } as unknown as LayoutData;

    const svgStub = {
      select: () => makeGroup(),
    } as unknown as Parameters<typeof engine.render>[1];

    const helpersStub = {
      insertMarkers: () => undefined,
      insertNode: async (_layer: unknown, node: { id: string; wrappingWidth?: number }) => {
        const tag = node.wrappingWidth === undefined ? "initial" : `rewrap:${node.wrappingWidth}`;
        events.push(`insertNode:${node.id}:${tag}`);
        await Promise.resolve();
        return makeElement("node", node.id, 100, 36, tag);
      },
      insertEdgeLabel: async (_layer: unknown, edge: { id: string }) => {
        events.push(`insertEdgeLabel:${edge.id}`);
        await Promise.resolve();
        return makeElement("edge", edge.id, 24, 14).node();
      },
      insertCluster: async (_layer: unknown, cluster: { id: string }) => {
        events.push(`insertCluster:${cluster.id}`);
        return { labelBBox: { width: 42, height: 16 } };
      },
      insertEdge: () => undefined,
      positionEdgeLabel: () => undefined,
    } as unknown as InternalHelpers;

    await engine.render(data, svgStub, helpersStub);

    const lastPass1Insert = Math.max(
      events.indexOf("insertNode:A:initial"),
      events.indexOf("insertNode:B:initial"),
      events.indexOf("insertNode:C:initial"),
      events.indexOf("insertEdgeLabel:e0"),
      events.indexOf("insertEdgeLabel:e1"),
    );
    const firstBbox = events.findIndex((entry) => entry.startsWith("bbox:"));
    const pass2Remove = events.indexOf("remove:node:B");
    const pass2Reinsert = events.indexOf("insertNode:B:rewrap:81");
    const pass2Bbox = events.indexOf("bbox:node:B:rewrap:81");
    const lastBbox = events.findLastIndex((entry) => entry.startsWith("bbox:"));
    const firstRoleOrBranchAttr = events.findIndex(
      (entry) => entry.endsWith(":data-diagram-role") || entry.endsWith(":data-branch"),
    );

    // Pass 1: every initial node & edge-label insert completes before the first bbox read.
    expect(lastPass1Insert).toBeLessThan(firstBbox);
    // Unwrapped nodes A, C and labeled edge e1 are measured in Pass 1 before any Pass 2 DOM writes.
    expect(events.indexOf("bbox:node:A:initial")).toBeLessThan(pass2Remove);
    expect(events.indexOf("bbox:node:C:initial")).toBeLessThan(pass2Remove);
    expect(events.indexOf("bbox:edge:e1:initial")).toBeLessThan(pass2Remove);
    expect(events).not.toContain("bbox:edge:e0:initial");
    expect(events).not.toContain("bbox:node:B:initial");
    // Pass 2: only wrapped node B is removed, re-inserted at widest+1 (81), and measured.
    expect(pass2Remove).toBeGreaterThan(-1);
    expect(pass2Reinsert).toBeGreaterThan(pass2Remove);
    expect(pass2Bbox).toBeGreaterThan(pass2Reinsert);
    // Style attributes are stamped only after all Pass 1 & Pass 2 bbox reads finish.
    expect(firstRoleOrBranchAttr).toBeGreaterThan(lastBbox);
    expect(appliedRoles.get("A")).toBe("entry");
    expect(appliedRoles.get("B")).toBe("decision");
    expect(appliedRoles.get("C")).toBe("terminal");
    expect(appliedBranches.get("e1")).toBe("yes");
  });
});

describe("clearFlowLabels (Dagre label clearance)", () => {
  it("slides a crowded Dagre edge label away from an arrowhead and box while keeping self-loops fixed", () => {
    const svg =
      '<svg id="m1" viewBox="0 0 300 220"><g class="root">' +
      '<g class="nodes">' +
      '<g class="node" id="m1-flowchart-A-0" transform="translate(100, 25)"><rect x="-40" y="-15" width="80" height="30"></rect></g>' +
      '<g class="node" id="m1-flowchart-B-1" transform="translate(100, 175)"><rect x="-40" y="-15" width="80" height="30"></rect></g>' +
      "</g>" +
      '<g class="edgePaths">' +
      '<path id="m1-L_A_B_0" class="flowchart-link" d="M100,40L100,160" marker-end="url(#m1_pointEnd)"></path>' +
      '<path id="m1-L_B_B_0" class="flowchart-link" d="M140,170C180,150,180,200,140,180" marker-end="url(#m1_pointEnd)"></path>' +
      "</g>" +
      '<g class="edgeLabels">' +
      '<g class="edgeLabel" transform="translate(210, 175)"><g class="label" data-id="L_B_B_0" transform="translate(-14, -7)"><foreignObject width="28" height="14"><div class="labelBkg">loop</div></foreignObject></g></g>' +
      '<g class="edgeLabel" transform="translate(100, 148)"><g class="label" data-id="L_A_B_0" transform="translate(-20, -8)"><foreignObject width="40" height="16"><div class="labelBkg">retry</div></foreignObject></g></g>' +
      "</g></g></svg>";

    const out = clearFlowLabels(svg, placeEdgeLabels);
    const matches = [
      ...out.matchAll(
        /<g class="edgeLabel" transform="translate\(([-\d.]+),\s*([-\d.]+)\)"><g class="label" data-id="([^"]+)"/g,
      ),
    ];
    const byId = new Map(matches.map((m) => [m[3], { x: Number(m[1]), y: Number(m[2]) }]));
    const main = byId.get("L_A_B_0");
    const loop = byId.get("L_B_B_0");
    expect(main).toBeDefined();
    expect(loop).toEqual({ x: 210, y: 175 });
    expect(main!.y).toBeLessThanOrEqual(140);
    expect(main!.y).toBeGreaterThanOrEqual(52);
  });

  it("expands viewBox when a moved Dagre label reaches past the SVG edge", () => {
    const svg =
      '<svg id="m2" viewBox="0 0 120 160"><g class="root">' +
      '<g class="nodes">' +
      '<g class="node" id="m2-flowchart-A-0" transform="translate(100, 20)"><rect x="-15" y="-12" width="30" height="24"></rect></g>' +
      '<g class="node" id="m2-flowchart-B-1" transform="translate(100, 140)"><rect x="-15" y="-12" width="30" height="24"></rect></g>' +
      "</g>" +
      '<g class="edgePaths">' +
      '<path id="m2-L_A_B_0" class="flowchart-link" d="M100,32L100,128" marker-end="url(#m2_pointEnd)"></path>' +
      "</g>" +
      '<g class="edgeLabels">' +
      '<g class="edgeLabel" transform="translate(100, 118)"><g class="label" data-id="L_A_B_0" transform="translate(-40, -8)"><foreignObject width="80" height="16"><div class="labelBkg">long label</div></foreignObject></g></g>' +
      "</g></g></svg>";

    const out = clearFlowLabels(svg, placeEdgeLabels);
    const vb = /viewBox="([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)"/.exec(out);
    expect(vb).not.toBeNull();
    const right = Number(vb![1]) + Number(vb![3]);
    expect(right).toBeGreaterThanOrEqual(144);
  });

  it("flattens relative commands and elliptical arcs for Mermaid cylinder paths", () => {
    const cylinder = "M0,10 a40,10 0,0,0 80,0 a40,10 0,0,0 -80,0 l0,30 a40,10 0,0,0 80,0 l0,-30";
    const pts = flattenPath(cylinder);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(0, 2);
    expect(Math.max(...xs)).toBeCloseTo(80, 2);
    expect(Math.min(...ys)).toBeCloseTo(0, 2);
    expect(Math.max(...ys)).toBeCloseTo(50, 2);

    // Compact SVG arc flags without separators (0180 -> largeArc=0, sweep=1, dx=80).
    const compact = flattenPath("M0,10a40,10 0 0180,0");
    expect(compact.at(-1)?.x).toBeCloseTo(80, 2);
    expect(Math.min(...compact.map((p) => p.y))).toBeCloseTo(0, 2);
  });

  it("measures exact painted bounds for stadiums, double circles, and cylinders", () => {
    const svg =
      '<svg id="m3" viewBox="0 0 300 260"><g class="root">' +
      '<g class="nodes">' +
      '<g class="node default" id="m3-flowchart-A-0" transform="translate(50, 40)">' +
      '<g class="basic label-container outer-path"><path d="M-20 -12 L20 -12 A12 12 0 0 1 20 12 L-20 12 A12 12 0 0 1 -20 -12 Z"></path></g>' +
      '<g class="label" transform="translate(-14, -7)"><foreignObject width="28" height="14"><div>Start</div></foreignObject></g>' +
      "</g>" +
      '<g class="node default" id="m3-flowchart-B-1" transform="translate(150, 40)">' +
      '<g class="basic label-container"><circle class="outer-circle" r="30" cx="0" cy="0"></circle><circle class="inner-circle" r="25" cx="0" cy="0"></circle></g>' +
      '<g class="label" transform="translate(-17, -7)"><foreignObject width="34" height="14"><div>Double</div></foreignObject></g>' +
      "</g>" +
      '<g class="node default" id="m3-flowchart-C-2" transform="translate(150, 160)">' +
      '<path d="M0,10 a40,10 0,0,0 80,0 a40,10 0,0,0 -80,0 l0,30 a40,10 0,0,0 80,0 l0,-30" class="basic label-container outer-path" transform="translate(-40, -25)"></path>' +
      '<g class="label" transform="translate(-30, -4)"><foreignObject width="60" height="14"><div>Database</div></foreignObject></g>' +
      "</g>" +
      "</g>" +
      '<g class="edgePaths">' +
      '<path id="m3-L_B_C_0" class="flowchart-link" d="M150,70L150,135" marker-end="url(#m3_pointEnd)"></path>' +
      "</g>" +
      '<g class="edgeLabels">' +
      '<g class="edgeLabel" transform="translate(150, 102)"><g class="label" data-id="L_B_C_0" transform="translate(-18, -8)"><foreignObject width="36" height="16"><div class="labelBkg">save</div></foreignObject></g></g>' +
      "</g></g></svg>";

    let captured: readonly { id: string; x: number; y: number; width: number; height: number }[] =
      [];
    clearFlowLabels(svg, (boxes, lines) => {
      captured = boxes;
      return placeEdgeLabels(boxes, lines);
    });

    const stadium = captured.find((b) => b.id === "m3-flowchart-A-0");
    const dblCircle = captured.find((b) => b.id === "m3-flowchart-B-1");
    const cylinder = captured.find((b) => b.id === "m3-flowchart-C-2");
    expect(stadium).toMatchObject({ x: 50, y: 40 });
    expect(stadium?.width).toBeCloseTo(64, 1);
    expect(stadium?.height).toBeCloseTo(24, 1);
    expect(dblCircle).toMatchObject({ x: 150, y: 40, width: 60, height: 60 });
    expect(cylinder).toMatchObject({ x: 150, y: 160 });
    expect(cylinder?.width).toBeCloseTo(80, 1);
    expect(cylinder?.height).toBeCloseTo(50, 1);
  });

  it("treats translated nested root subgraphs as solid obstacles for outer labels", () => {
    // Nested subgraph S1 translates to (100, 80) with cluster rect (8, -2, 200, 80) -> outer x [108, 308], y [78, 158].
    // Outer edge passes right beside S1 along x=96, y 30..210 with label centered at (96, 120) overlapping S1.
    const nested =
      '<g class="root" transform="translate(100, 80)">' +
      '<g class="clusters"><g class="cluster" id="m4-S1"><rect x="8" y="-2" width="200" height="80"></rect>' +
      '<g class="cluster-label" transform="translate(60, 2)"><foreignObject width="80" height="16"><div>Stage one</div></foreignObject></g></g></g>' +
      '<g class="nodes"><g class="node" id="m4-N1" transform="translate(50, 40)"><rect x="-20" y="-12" width="40" height="24"></rect></g></g>' +
      "</g>";
    const svg =
      '<svg id="m4" viewBox="0 0 340 240"><g class="root">' +
      '<g class="nodes">' +
      '<g class="node" id="m4-N0" transform="translate(96, 20)"><rect x="-20" y="-10" width="40" height="20"></rect></g>' +
      nested +
      '<g class="node" id="m4-N7" transform="translate(96, 220)"><rect x="-20" y="-10" width="40" height="20"></rect></g>' +
      "</g>" +
      '<g class="edgePaths">' +
      '<path id="m4-L_N0_N7_0" class="flowchart-link" d="M96,30L96,210" marker-end="url(#m4_pointEnd)"></path>' +
      "</g>" +
      '<g class="edgeLabels">' +
      '<g class="edgeLabel" transform="translate(96, 120)"><g class="label" data-id="L_N0_N7_0" transform="translate(-24, -8)"><foreignObject width="48" height="16"><div class="labelBkg">skip</div></foreignObject></g></g>' +
      "</g></g></svg>";

    const out = clearFlowLabels(svg, placeEdgeLabels);
    const moved =
      /<g class="edgeLabel" transform="translate\(([-\d.]+),\s*([-\d.]+)\)"><g class="label" data-id="L_N0_N7_0"/.exec(
        out,
      );
    expect(moved).not.toBeNull();
    const lx = Number(moved![1]);
    const ly = Number(moved![2]);
    // Label box is 48x16 (half-width 24, half-height 8). It must stay clear of S1 [108..308] x [78..158].
    const clearsHorizontally = lx + 24 <= 108 || lx - 24 >= 308;
    const clearsVertically = ly + 8 <= 78 || ly - 8 >= 158;
    expect(clearsHorizontally || clearsVertically).toBe(true);
  });

  it("recognizes hand-drawn rough-node groups as solid obstacles", () => {
    const svg =
      '<svg id="m5" viewBox="0 0 240 220"><g class="root">' +
      '<g class="nodes">' +
      '<g class="rough-node default" id="m5-flowchart-A-0" transform="translate(100, 30)"><g class="basic label-container"><path d="M-40 -15 L40 -15 L40 15 L-40 15 Z"></path></g></g>' +
      '<g class="rough-node default" id="m5-flowchart-B-1" transform="translate(100, 175)"><g class="basic label-container"><path d="M-40 -15 L40 -15 L40 15 L-40 15 Z"></path></g></g>' +
      "</g>" +
      '<g class="edgePaths">' +
      '<path id="m5-L_A_B_0" class="flowchart-link" d="M100,45L100,160" marker-end="url(#m5_pointEnd)"></path>' +
      "</g>" +
      '<g class="edgeLabels">' +
      '<g class="edgeLabel" transform="translate(100, 150)"><g class="label" data-id="L_A_B_0" transform="translate(-20, -8)"><foreignObject width="40" height="16"><div class="labelBkg">approved</div></foreignObject></g></g>' +
      "</g></g></svg>";

    let capturedIds: string[] = [];
    const out = clearFlowLabels(svg, (boxes, lines) => {
      capturedIds = boxes.map((b) => b.id);
      return placeEdgeLabels(boxes, lines);
    });
    expect(capturedIds).toEqual(["m5-flowchart-A-0", "m5-flowchart-B-1"]);
    const moved =
      /<g class="edgeLabel" transform="translate\(([-\d.]+),\s*([-\d.]+)\)"><g class="label" data-id="L_A_B_0"/.exec(
        out,
      );
    expect(moved).not.toBeNull();
    expect(Number(moved![2])).toBeLessThanOrEqual(142);
    expect(Number(moved![2])).toBeGreaterThanOrEqual(56);
  });
});
