import type { MermaidConfig } from "mermaid";
import { reportError } from "../api/report.ts";
import type { Point } from "../utils/organicLayout.ts";
import { flattenPath } from "../utils/svgPath.ts";
import { loadMermaidModules, ORGANIC_LAYOUT } from "./mermaidPreload.ts";

export type DiagramLayout = "organic" | "dagre";

export const DIAGRAM_FONT_PX = 11.5;

const HORIZONTAL_FLOW = /^\s*(?:flowchart|graph)\s+(?:LR|RL)\b/m;
const FLOWCHART = /^(?:flowchart|graph)(?![-\w])/;
const FRONTMATTER = /^\s*---[^\S\r\n]*\r?\n(?:[\s\S]*?\r?\n)?---[^\S\r\n]*(?:\r?\n|$)/;
const DIRECTIVE = /%%\{[\s\S]*?\}%%/g;

/** Whether Mermaid source declares a flowchart, past any frontmatter, directives and comments. */
export function isFlowchart(code: string): boolean {
  const body = code
    .replace(/^\uFEFF/, "")
    .replace(FRONTMATTER, "")
    .replace(DIRECTIVE, "");
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    if (text === "" || text.startsWith("%%")) continue;
    return FLOWCHART.test(text);
  }
  return false;
}

/**
 * Box and edge labels in flowcharts. Mermaid measures them with these rules in place, so boxes
 * fit the tighter lines, lines that wrap drop the space at their end and centre on their words,
 * and an edge label's pill, which masks the line under it, hugs its text with rounded corners.
 */
export const FLOWCHART_CSS = `.node .label foreignObject > div {
  line-height: 1.32 !important;
  white-space: normal !important;
}
.edgeLabel .labelBkg {
  display: inline-block !important;
  vertical-align: top;
  max-width: 96px !important;
  min-width: min-content;
  min-width: calc-size(min-content, min(size, 150px));
  box-sizing: border-box;
  line-height: 1.2 !important;
  padding: 0.5px 3px;
  border-radius: 4px;
  white-space: normal !important;
  overflow-wrap: break-word;
  text-align: center;
  text-wrap: balance;
}`;

/**
 * Mermaid pulls a line's end back 4 px from the box it reaches, and the margin variants, used by
 * its neo look, also hide that last 4 px of line. Each open arrowhead stops ~2.4 px short of the
 * box edge so its strokes never overlap the node outline, while a stem joins cleanly to the line.
 */
const OPEN_ARROWHEADS: Record<string, { refX: number; d: string }> = {
  End: { refX: 6, d: "M 5.5 6 L 7.6 6 M 2.6 3.4 L 7.6 6 L 2.6 8.6" },
  "End-margin": { refX: 6, d: "M 1.5 6 L 7.6 6 M 2.6 3.4 L 7.6 6 L 2.6 8.6" },
  Start: { refX: 6, d: "M 6.5 6 L 4.4 6 M 9.4 3.4 L 4.4 6 L 9.4 8.6" },
  "Start-margin": { refX: 6, d: "M 10.5 6 L 4.4 6 M 9.4 3.4 L 4.4 6 L 9.4 8.6" },
};

const POINT_MARKER = /<marker\b([^>]*)>[\s\S]*?<\/marker>/g;
const POINT_ID = /-point(End|Start)(-margin)?(?:_[\w-]*)?$/;
const EDGE_PATHS_GROUP = /<g\b[^>]*\bclass="[^"]*\bedgePaths\b[^"]*"[^>]*>([\s\S]*?)<\/g>/g;
const PATH_TAG = /<path\b([^>]*)>/g;
const SVG_STYLE = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
const HOISTED_KEYFRAMES = new Set(["edge-animation-frame", "dash"]);
const KEYFRAMES_START = /@(?:-[a-z]+-)?keyframes\s+(?:"([^"]+)"|'([^']+)'|([\w-]+))\s*\{/iy;

/** Index past a CSS comment or quoted string at `i`, or `i` when neither starts there. */
function skipCssToken(css: string, i: number): number {
  const ch = css[i];
  if (ch === "/" && css[i + 1] === "*") {
    const end = css.indexOf("*/", i + 2);
    return end === -1 ? css.length : end + 2;
  }
  if (ch === '"' || ch === "'") {
    let j = i + 1;
    while (j < css.length && css[j] !== ch) j += css[j] === "\\" ? 2 : 1;
    return j < css.length ? j + 1 : css.length;
  }
  return i;
}

/**
 * Strips Mermaid's built-in `@keyframes` rules from `<style>` elements inside a rendered SVG.
 * Those animations are declared once in `styles.css` so inserting a diagram SVG never mutates the
 * document's global keyframes map and forces Chromium to restyle the whole page.
 */
export function stripSvgKeyframes(svg: string): string {
  return svg.replace(SVG_STYLE, (whole: string, attrs: string, css: string) => {
    let out = "";
    let last = 0;
    let i = 0;
    while (i < css.length) {
      const skipped = skipCssToken(css, i);
      if (skipped !== i) {
        i = skipped;
        continue;
      }
      if (css[i] === "@") {
        KEYFRAMES_START.lastIndex = i;
        const match = KEYFRAMES_START.exec(css);
        const name = match?.[1] ?? match?.[2] ?? match?.[3];
        if (match && name !== undefined && HOISTED_KEYFRAMES.has(name)) {
          let j = i + match[0].length;
          let depth = 1;
          while (j < css.length && depth > 0) {
            const innerSkipped = skipCssToken(css, j);
            if (innerSkipped !== j) {
              j = innerSkipped;
              continue;
            }
            if (css[j] === "{") depth += 1;
            else if (css[j] === "}") depth -= 1;
            j += 1;
          }
          if (depth === 0) {
            out += css.slice(last, i);
            last = j;
            i = j;
            continue;
          }
        }
      }
      i += 1;
    }
    if (last === 0) return whole;
    out += css.slice(last);
    return out.trim() === "" ? "" : `<style${attrs}>${out}</style>`;
  });
}

/**
 * Redraws Mermaid's solid triangle arrowheads as two-line open chevrons. The stroke comes from
 * Mermaid's marker colour, and `fill: none` beats its `.marker` fill rule. Other markers, such
 * as circles and crosses, stay as Mermaid drew them.
 */
export function openArrowheads(svg: string): string {
  return svg.replace(POINT_MARKER, (marker: string, attrs: string) => {
    const id = /\bid="([^"]*)"/.exec(attrs)?.[1] ?? "";
    const kind = POINT_ID.exec(id);
    const shape = kind ? OPEN_ARROWHEADS[`${kind[1]}${kind[2] ?? ""}`] : undefined;
    if (!shape) return marker;
    const className = /\bclass="([^"]*)"/.exec(attrs)?.[1];
    const stroke = /<path\b[^>]*\bstroke="([^"]*)"/.exec(marker)?.[1];
    return (
      `<marker id="${id}"${className === undefined ? "" : ` class="${className}"`}` +
      ` viewBox="0 0 12 12" refX="${shape.refX}" refY="6" markerUnits="userSpaceOnUse"` +
      ` markerWidth="12" markerHeight="12" orient="auto">` +
      `<path d="${shape.d}" class="arrowMarkerPath"${stroke === undefined ? "" : ` stroke="${stroke}"`}` +
      ` style="fill:none;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round;stroke-dasharray:none"></path>` +
      `</marker>`
    );
  });
}

/**
 * Adds a sibling overlay of single-direction flowchart arrows so CSS can glide continuous
 * same-width directional streaks along them without duplicating markers or animating undirected
 * and bidirectional lines.
 */
export function addEdgeFlowStreaks(svg: string): string {
  return svg.replace(EDGE_PATHS_GROUP, (group: string, inner: string) => {
    const streaks: string[] = [];
    for (const match of inner.matchAll(PATH_TAG)) {
      const attrs = match[1] ?? "";
      const className = /\bclass="([^"]*)"/.exec(attrs)?.[1] ?? "";
      if (!/\bflowchart-link\b/.test(className) || /\bedge-thickness-invisible\b/.test(className)) {
        continue;
      }
      const d = /\bd="([^"]*)"/.exec(attrs)?.[1] ?? "";
      if (d === "") continue;
      const hasEnd = /\bmarker-end="url\(/.test(attrs);
      const hasStart = /\bmarker-start="url\(/.test(attrs);
      if (hasEnd === hasStart) continue;
      const classes = ["diagram-flow-streak"];
      if (hasStart) classes.push("diagram-flow-reverse");
      if (/\bedge-thickness-thick\b/.test(className)) classes.push("diagram-flow-thick");
      streaks.push(`<path d="${d}" class="${classes.join(" ")}" aria-hidden="true"></path>`);
    }
    if (streaks.length === 0) return group;
    return `${group}<g class="edgeFlow" aria-hidden="true">${streaks.join("")}</g>`;
  });
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const CLUSTER =
  /(<g\b[^>]*\bclass="cluster\b[^"]*"[^>]*>\s*<rect\b([^>]*)>(?:<\/rect>)?\s*<g\b[^>]*\bclass="cluster-label\b[^"]*"[^>]*\btransform="translate\()\s*([-\d.e]+)\s*,\s*([-\d.e]+)(\)"[^>]*>\s*<foreignObject\b[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)")/g;
const EDGE_LABEL =
  /<g\b[^>]*\bclass="edgeLabel"[^>]*\btransform="translate\(\s*([-\d.e]+)\s*,\s*([-\d.e]+)\)"[^>]*>\s*<g\b[^>]*\bclass="label"[^>]*\btransform="translate\(\s*([-\d.e]+)\s*,\s*([-\d.e]+)\)"[^>]*>\s*<foreignObject\b[^>]*\bwidth="([\d.]+)"[^>]*\bheight="([\d.]+)"/g;
/** Room kept between a cluster title and a line or label beside it. */
const TITLE_GAP = 4;
/** How far above a title a line still counts as running into it, so a title never sits under an arriving curve. */
const TITLE_REACH = 8;
/** A moved title keeps this far inside its cluster's sides. */
const TITLE_INSET = 6;

function attr(attrs: string, name: string): number | null {
  const raw = new RegExp(`\\b${name}="([-\\d.e]+)"`).exec(attrs)?.[1];
  return raw === undefined ? null : Number(raw);
}

/** The horizontal stretches a polyline covers while it is between `top` and `bottom`. */
function spansInBand(points: readonly Point[], top: number, bottom: number): [number, number][] {
  const spans: [number, number][] = [];
  for (let i = 1; i < points.length; i += 1) {
    const { x: x1, y: y1 } = points[i - 1] ?? { x: 0, y: 0 };
    const { x: x2, y: y2 } = points[i] ?? { x: 0, y: 0 };
    if (Math.max(y1, y2) < top || Math.min(y1, y2) > bottom) continue;
    const at = (y: number) => (y2 === y1 ? x1 : x1 + ((x2 - x1) * (y - y1)) / (y2 - y1));
    const ya = Math.max(Math.min(y1, y2), top);
    const yb = Math.min(Math.max(y1, y2), bottom);
    const xs = y1 === y2 ? [x1, x2] : [at(ya), at(yb)];
    spans.push([Math.min(...xs), Math.max(...xs)]);
  }
  return spans;
}

const ROOT_OPEN = /<g\b[^>]*\bclass="[^"]*\broot\b[^"]*"[^>]*>/g;
const G_TAG = /<\/?g\b[^>]*>/g;

/** Finds the index right after the matching `</g>` for a `<g...>` tag opening at `openEnd`. */
function findGroupEnd(source: string, openEnd: number): number {
  G_TAG.lastIndex = openEnd;
  let depth = 1;
  for (let match = G_TAG.exec(source); match !== null; match = G_TAG.exec(source)) {
    const tag = match[0];
    if (tag.startsWith("</")) {
      depth -= 1;
      if (depth === 0) return match.index + tag.length;
    } else if (!tag.endsWith("/>")) {
      depth += 1;
    }
  }
  return -1;
}

/** Clears cluster titles within a single Dagre root using only that root's own edges and labels. */
function clearRootClusterTitles(fragment: string): string {
  const lines = [...fragment.matchAll(EDGE_PATHS_GROUP)]
    .flatMap((group) => [...(group[1] ?? "").matchAll(PATH_TAG)])
    .map((match) => /\bd="([^"]*)"/.exec(match[1] ?? "")?.[1] ?? "")
    .filter((d) => d !== "")
    .map(flattenPath);
  const labels: Box[] = [];
  for (const match of fragment.matchAll(EDGE_LABEL)) {
    const [, cx, cy, dx, dy, width, height] = match.map(Number) as number[] as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    if (width <= 0 || height <= 0) continue;
    const left = cx + dx;
    const top = cy + dy;
    labels.push({ left, top, right: left + width, bottom: top + height });
  }
  if (lines.length === 0 && labels.length === 0) return fragment;

  return fragment.replace(
    CLUSTER,
    (
      whole: string,
      head: string,
      rectAttrs: string,
      rawX: string,
      rawY: string,
      tail: string,
      w: string,
      h: string,
    ) => {
      const rx = attr(rectAttrs, "x");
      const rw = attr(rectAttrs, "width");
      const x = Number(rawX);
      const y = Number(rawY);
      const width = Number(w);
      const height = Number(h);
      if (rx === null || rw === null || width <= 0) return whole;
      const top = y - TITLE_REACH;
      const bottom = y + height + TITLE_GAP / 2;
      const taken: [number, number][] = [
        ...lines.flatMap((points) => spansInBand(points, top, bottom)),
        ...labels
          .filter((box) => box.bottom > y && box.top < y + height)
          .map((box): [number, number] => [box.left, box.right]),
      ].map(([left, right]) => [left - TITLE_GAP, right + TITLE_GAP]);
      const clear = (left: number) =>
        taken.every(([from, to]) => left + width <= from || left >= to);
      if (clear(x)) return whole;
      const min = rx + TITLE_INSET;
      const max = rx + rw - TITLE_INSET - width;
      const candidates = [min, max, ...taken.flatMap(([from, to]) => [from - width, to])].filter(
        (left) => left >= min - 0.01 && left <= max + 0.01 && clear(left),
      );
      if (candidates.length === 0) return whole;
      const best = candidates.reduce((a, b) => (Math.abs(b - x) < Math.abs(a - x) ? b : a));
      return `${head}${Math.round(best * 1000) / 1000}, ${rawY}${tail}`;
    },
  );
}

/**
 * Dagre centres a subgraph's title over the subgraph, which is where a line entering it from
 * above arrives, so the arrow and its label run through the title. This processes each Dagre
 * `<g class="root">` in its own local coordinates (recursing into nested roots first so outer
 * edges never leak across transforms) and slides each crossed title sideways to the nearest
 * clear place inside its subgraph.
 */
export function clearClusterTitles(svg: string): string {
  ROOT_OPEN.lastIndex = 0;
  const first = ROOT_OPEN.exec(svg);
  if (!first) return clearRootClusterTitles(svg);

  const processScope = (scope: string): string => {
    const nested: string[] = [];
    let masked = "";
    let cursor = 0;
    let searchFrom = 0;
    while (searchFrom < scope.length) {
      ROOT_OPEN.lastIndex = searchFrom;
      const match = ROOT_OPEN.exec(scope);
      if (!match) break;
      const openEnd = match.index + match[0].length;
      const closeEnd = findGroupEnd(scope, openEnd);
      if (closeEnd === -1) break;
      const inner = scope.slice(openEnd, closeEnd - 4);
      const clearedInner = processScope(inner);
      const token = `\0ROOT_${nested.length}\0`;
      nested.push(`${match[0]}${clearedInner}</g>`);
      masked += scope.slice(cursor, match.index) + token;
      cursor = closeEnd;
      searchFrom = closeEnd;
    }
    masked += scope.slice(cursor);
    const cleared = clearRootClusterTitles(masked);
    return cleared.replace(/\0ROOT_(\d+)\0/g, (_m, idx: string) => nested[Number(idx)] ?? "");
  };

  return processScope(svg);
}

let renderCount = 0;
let queue: Promise<unknown> = Promise.resolve();
let lastConfigKey: string | null = null;

function configKey(
  light: boolean,
  horizontal: boolean,
  engine: string,
  flowchart: boolean,
): string {
  return `${light ? 1 : 0}:${horizontal ? 1 : 0}:${engine}:${flowchart ? 1 : 0}`;
}

function settings(
  light: boolean,
  horizontal: boolean,
  layout: string,
  flowchart: boolean,
): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    // Keep failed renders from writing an error SVG into document.body; the reader falls back to source.
    suppressErrorRendering: true,
    theme: "base",
    // Mermaid 12's neo look pads a box label 16 px aside and 12 px above, and a hexagon 70 px.
    ...(flowchart ? { look: "classic" as const, themeCSS: FLOWCHART_CSS } : {}),
    // Dagre honors nodeSpacing and rankSpacing for flowcharts; Mermaid's ELK default ignores them.
    layout,
    fontFamily: "inherit",
    fontSize: DIAGRAM_FONT_PX,
    themeVariables: light
      ? {
          fontSize: `${DIAGRAM_FONT_PX}px`,
          background: "#ffffff",
          primaryColor: "#f5f5f5",
          primaryBorderColor: "#7a7a7a",
          nodeBorder: "#7a7a7a",
          secondaryBorderColor: "#7a7a7a",
          tertiaryBorderColor: "#7a7a7a",
          primaryTextColor: "#1a1a1a",
          lineColor: "#666666",
          secondaryColor: "#ececec",
          tertiaryColor: "#ffffff",
          edgeLabelBackground: "#ffffff",
        }
      : {
          fontSize: `${DIAGRAM_FONT_PX}px`,
          background: "#000000",
          primaryColor: "#161616",
          primaryBorderColor: "#686868",
          nodeBorder: "#686868",
          secondaryBorderColor: "#686868",
          tertiaryBorderColor: "#686868",
          primaryTextColor: "#e5e5e5",
          lineColor: "#8e8e8e",
          secondaryColor: "#0a0a0a",
          tertiaryColor: "#000000",
          edgeLabelBackground: "#000000",
        },
    flowchart: {
      useMaxWidth: true,
      diagramPadding: 4,
      nodeSpacing: 16,
      // Horizontal flows need slightly wider rank gaps so edge labels clear arrowheads.
      rankSpacing: horizontal ? 32 : 20,
      padding: 6,
      wrappingWidth: 115,
      minNodeWidth: 40,
      // Dagre needs extra margin under subgraph titles; in Organic, Mermaid adds half of this
      // margin to every edge label's y, which would shift labels down onto boxes below them.
      ...(layout === "dagre" ? { subGraphTitleMargin: { top: 4, bottom: 16 } } : {}),
    },
    state: {
      useMaxWidth: true,
      fontSize: DIAGRAM_FONT_PX,
      nodeSpacing: 16,
      rankSpacing: 20,
      padding: 6,
      wrappingWidth: 115,
      minNodeWidth: 40,
    },
    sequence: {
      useMaxWidth: true,
      diagramMarginX: 10,
      diagramMarginY: 6,
      actorMargin: 22,
      messageMargin: 22,
      boxMargin: 6,
      noteMargin: 6,
      width: 105,
      height: 34,
      actorFontSize: DIAGRAM_FONT_PX,
      messageFontSize: DIAGRAM_FONT_PX,
      noteFontSize: DIAGRAM_FONT_PX,
    },
    class: {
      useMaxWidth: true,
      diagramPadding: 4,
      nodeSpacing: 16,
      rankSpacing: 20,
      padding: 6,
    },
    er: {
      useMaxWidth: true,
      diagramPadding: 4,
      nodeSpacing: 16,
      rankSpacing: 20,
      entityPadding: 8,
    },
  };
}

/** `layout` is the one that drew `svg`: Dagre stands in when the organic layout fails. */
export interface Drawing {
  svg: string;
  layout: DiagramLayout;
}

async function draw(code: string, light: boolean, layout: DiagramLayout): Promise<Drawing> {
  const [{ default: mermaid }, { registerOrganicLayout, organicRenderAttempts }] =
    await loadMermaidModules();
  registerOrganicLayout(mermaid);
  const horizontal = HORIZONTAL_FLOW.test(code);
  const flowchart = isFlowchart(code);
  const render = async (name: DiagramLayout): Promise<Drawing> => {
    const engine = name === "organic" ? ORGANIC_LAYOUT : "dagre";
    const key = configKey(light, horizontal, engine, flowchart);
    if (key !== lastConfigKey) {
      mermaid.initialize(settings(light, horizontal, engine, flowchart));
      lastConfigKey = key;
    }
    renderCount += 1;
    const { svg } = await mermaid.render(`mermaid-${renderCount}`, code);
    const placed = flowchart ? clearClusterTitles(svg) : svg;
    return { svg: addEdgeFlowStreaks(openArrowheads(stripSvgKeyframes(placed))), layout: name };
  };
  if (layout === "dagre") return render("dagre");
  const before = organicRenderAttempts();
  try {
    return await render("organic");
  } catch (error) {
    // Only fall back when Mermaid finished parsing and entered organic layout; syntax and
    // preprocessing failures must reject so the reader displays the raw source.
    if (organicRenderAttempts() === before) throw error;
    reportError("mermaid-organic-layout", error);
    return render("dagre");
  }
}

/**
 * Renders Mermaid source to SVG. `mermaid.initialize` sets one config for every diagram, so
 * renders queue one after another and two diagrams never draw with each other's theme or layout.
 */
export function renderMermaid(
  code: string,
  light: boolean,
  layout: DiagramLayout,
): Promise<Drawing> {
  const run = queue.then(() => draw(code, light, layout));
  queue = run.catch(() => undefined);
  return run;
}
