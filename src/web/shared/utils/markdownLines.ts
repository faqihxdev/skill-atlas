const FRONTMATTER = /^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;

export interface SplitMarkdown {
  /** Raw frontmatter block without trailing newline, or null when the file has none. */
  frontmatter: string | null;
  /** Number of 1-based lines occupied by the frontmatter block (0 when none). */
  frontmatterLines: number;
  /** Markdown body after the frontmatter. */
  body: string;
  /** Line offset to add to 1-based body lines to recover 1-based file lines. */
  lineOffset: number;
}

function countNewlines(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

/** Splits YAML frontmatter from markdown while preserving the exact 1-based line offset. */
export function splitFrontmatter(text: string): SplitMarkdown {
  const match = FRONTMATTER.exec(text);
  if (!match) {
    return { frontmatter: null, frontmatterLines: 0, body: text, lineOffset: 0 };
  }
  const prefix = match[0];
  const newlines = countNewlines(prefix);
  const endsWithNewline = prefix.endsWith("\n");
  const frontmatterLines = endsWithNewline ? newlines : newlines + 1;
  const frontmatter = prefix.replace(/\r?\n$/, "");
  return {
    frontmatter,
    frontmatterLines,
    body: text.slice(prefix.length),
    lineOffset: frontmatterLines,
  };
}

/** The top-level fields of a frontmatter block, in file order. */
export type FrontmatterFields = [string, unknown][];

/** YAML and `trim` disagree about whitespace other than the space, so a line with any is not simple. */
const ODD_CHARACTER = /[\p{Cc}\uFEFF]|(?! )\p{Z}/u;
/** The key stays far below the 1,024 characters past which YAML rejects it. */
const SIMPLE_FIELD = /^([A-Za-z_][\w-]{0,99}):(?= |$)(.*)$/;
/** The plain words YAML does not read as text, whether as a value or as a key. */
const PLAIN_WORDS = new Map<string, boolean | null>([
  ["", null],
  ["~", null],
  ["null", null],
  ["Null", null],
  ["NULL", null],
  ["true", true],
  ["True", true],
  ["TRUE", true],
  ["false", false],
  ["False", false],
  ["FALSE", false],
]);
const SIMPLE_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** The other notations YAML may read as a number, such as 007, +1, .5, 1e3, 0x1F and .inf. */
const NUMBER_LIKE =
  /^[-+]?(?:\.?\d+|\d+\.\d*)(?:e[-+]?\d+)?$|^0[ox][\da-f]+$|^[-+]?\.(?:inf|nan)$/i;
const YAML_INDICATOR = /^[-?:,[\]{}#&*!|>%@`]/;

/** One scalar on its own line, or undefined when only a YAML parser can say what it means. */
function simpleScalar(text: string): string | number | boolean | null | undefined {
  if (text.startsWith('"')) {
    try {
      // Every escape JSON has means the same in YAML, and JSON rejects the ones only YAML has.
      const value: unknown = JSON.parse(text);
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }
  if (text.startsWith("'")) {
    return /^'([^']*(?:''[^']*)*)'$/.exec(text)?.[1]?.replaceAll("''", "'");
  }
  const word = PLAIN_WORDS.get(text);
  if (word !== undefined) return word;
  if (SIMPLE_NUMBER.test(text)) return Number(text);
  const ambiguous =
    YAML_INDICATOR.test(text) ||
    text.includes(":") ||
    text.includes(" #") ||
    NUMBER_LIKE.test(text);
  return ambiguous ? undefined : text;
}

/**
 * Reads a frontmatter block from `splitFrontmatter` that is nothing but `key: scalar` lines, exactly as
 * `frontmatterFields` would, without the YAML parser. Anything else is "complex", valid or not.
 */
export function parseSimpleFrontmatter(frontmatter: string): FrontmatterFields | "complex" {
  const fields = new Map<string, unknown>();
  for (const line of frontmatter.split(/\r?\n/).slice(1, -1)) {
    if (line === "") continue;
    const [, key, rest] = (ODD_CHARACTER.test(line) ? null : SIMPLE_FIELD.exec(line)) ?? [];
    if (key === undefined || rest === undefined) return "complex";
    if (PLAIN_WORDS.has(key) || fields.has(key)) return "complex";
    const value = simpleScalar(rest.trim());
    if (value === undefined) return "complex";
    fields.set(key, value);
  }
  return [...fields];
}

export type LineTarget =
  | { kind: "none" }
  | { kind: "frontmatter"; line: number }
  | { kind: "body"; bodyLine: number; line: number };

export function resolveMarkdownLine(split: SplitMarkdown, markLine: number | null): LineTarget {
  if (markLine === null || markLine < 1) return { kind: "none" };
  if (split.frontmatter !== null && markLine <= split.frontmatterLines) {
    return { kind: "frontmatter", line: markLine };
  }
  return { kind: "body", bodyLine: Math.max(1, markLine - split.lineOffset), line: markLine };
}

interface HastPosition {
  start: { line: number };
  end: { line: number };
}

export interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: HastPosition;
}

const BLOCK_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "tr",
  "pre",
  "blockquote",
  "hr",
]);

interface Candidate {
  node: HastNode;
  parent: HastNode;
  depth: number;
  start: number;
  end: number;
}

function collectBlocks(node: HastNode, depth: number, out: Candidate[]): void {
  if (!node.children) return;
  for (const child of node.children) {
    if (
      child.type === "element" &&
      child.tagName &&
      BLOCK_TAGS.has(child.tagName) &&
      child.position
    ) {
      out.push({
        node: child,
        parent: node,
        depth: depth + 1,
        start: child.position.start.line,
        end: child.position.end.line,
      });
    }
    collectBlocks(child, depth + 1, out);
  }
}

/**
 * Picks the single most specific block in a HAST tree for a 1-based body line.
 * Prefers the deepest containing block (smallest span on ties), then the next block after
 * a blank or separator line, and finally the last block when the line is past the end.
 */
function findBlockForBodyLine(tree: HastNode, bodyLine: number): Candidate | null {
  const candidates: Candidate[] = [];
  collectBlocks(tree, 0, candidates);
  if (candidates.length === 0) return null;

  const containing = candidates.filter(
    (candidate) => candidate.start <= bodyLine && bodyLine <= candidate.end,
  );
  if (containing.length > 0) {
    containing.sort(
      (a, b) => b.depth - a.depth || a.end - a.start - (b.end - b.start) || a.start - b.start,
    );
    return containing[0] ?? null;
  }

  const after = candidates.find((candidate) => candidate.start >= bodyLine);
  if (after) return after;

  return candidates.at(-1) ?? null;
}

type LineMarkMode = "true" | "words";

function applyLineMark(node: HastNode, mark: LineMarkMode): void {
  // Markdown.tsx unwraps <pre> so Mermaid diagrams do not nest in <pre>, so mark its <code> child too.
  if (node.tagName === "pre") {
    const codeChild = node.children?.find(
      (child) => child.type === "element" && child.tagName === "code",
    );
    if (codeChild) {
      codeChild.properties = { ...codeChild.properties, "data-line-mark": mark };
      return;
    }
  }
  node.properties = {
    ...node.properties,
    "data-line-mark": mark,
    "aria-current": "location",
    tabIndex: -1,
  };
}

function buildFindingSlot(chosen: HastNode): HastNode {
  const slot: HastNode = {
    type: "element",
    tagName: "div",
    properties: { "data-finding-callout-slot": "true" },
    children: [],
  };
  if (chosen.tagName === "tr") {
    const columns =
      chosen.children?.filter(
        (child) => child.type === "element" && (child.tagName === "td" || child.tagName === "th"),
      ).length ?? 1;
    return {
      type: "element",
      tagName: "tr",
      properties: { "data-finding-callout-row": "true" },
      children: [
        {
          type: "element",
          tagName: "td",
          properties: { colSpan: Math.max(1, columns), "data-finding-callout-cell": "true" },
          children: [slot],
        },
      ],
    };
  }
  if (chosen.tagName === "li") {
    return {
      type: "element",
      tagName: "li",
      properties: { "data-finding-callout-item": "true" },
      children: [slot],
    };
  }
  return slot;
}

/** Rehype plugin that marks the rendered block corresponding to a 1-based markdown body line. */
export function markBodyLinePlugin(
  bodyLine: number,
  mark: LineMarkMode = "true",
  insertFindingSlot = false,
) {
  return function rehypeMarkBodyLine() {
    return function transformer(tree: HastNode): void {
      const chosen = findBlockForBodyLine(tree, bodyLine);
      if (!chosen) return;
      applyLineMark(chosen.node, mark);
      if (insertFindingSlot && chosen.parent.children) {
        const index = chosen.parent.children.indexOf(chosen.node);
        if (index !== -1) {
          chosen.parent.children.splice(index, 0, buildFindingSlot(chosen.node));
        }
      }
    };
  };
}
