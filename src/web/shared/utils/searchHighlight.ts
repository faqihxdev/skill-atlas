export const SEARCH_HIGHLIGHT_NAME = "search-match";

const SKIP_TAGS = new Set(["SVG", "STYLE", "SCRIPT"]);
const BREAK_TAGS = new Set([
  "BR",
  "TD",
  "TH",
  "TR",
  "LI",
  "P",
  "DIV",
  "PRE",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
]);

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Maps each code-unit index in `original.toLowerCase()` back to its span in `original`. */
function buildLowerMap(original: string): { starts: number[]; ends: number[] } {
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < original.length; i += 1) {
    const step = isHighSurrogate(original.charCodeAt(i)) && i + 1 < original.length ? 2 : 1;
    const lowered = original.slice(i, i + step).toLowerCase();
    for (let k = 0; k < lowered.length; k += 1) {
      starts.push(i);
      ends.push(i + step);
    }
    if (step === 2) i += 1;
  }
  return { starts, ends };
}

/** Splits a user search string into normalized lowercase query words. */
export function queryTerms(query: string): string[] {
  return query.replaceAll("\0", " ").toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Finds merged `[start, end)` spans in `text` for every occurrence of the search phrase and
 * individual query words, matching how the palette marks words in its snippets.
 */
export function findTermSpans(text: string, terms: readonly string[]): [number, number][] {
  const words = terms.map((term) => term.replaceAll("\0", "").toLowerCase()).filter(Boolean);
  if (words.length === 0 || text.length === 0) return [];
  const phrase = words.join(" ");
  const unique = [...new Set(words)];
  const patterns = phrase !== unique[0] ? [phrase, ...unique] : unique;

  const lower = text.toLowerCase();
  const sameLength = lower.length === text.length;
  const map = sameLength ? null : buildLowerMap(text);
  const toOriginal = (start: number, end: number): [number, number] =>
    map ? [map.starts[start] ?? 0, map.ends[end - 1] ?? text.length] : [start, end];

  const raw: [number, number][] = [];
  for (const pattern of patterns) {
    let pos = lower.indexOf(pattern, 0);
    while (pos !== -1) {
      raw.push(toOriginal(pos, pos + pattern.length));
      pos = lower.indexOf(pattern, pos + pattern.length);
    }
  }
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const spans: [number, number][] = [];
  for (const span of raw) {
    const prev = spans.at(-1);
    if (prev && span[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], span[1]);
    } else {
      spans.push([span[0], span[1]]);
    }
  }
  return spans;
}

/**
 * Picks the span that best represents `terms`: the full query phrase first, then the densest
 * local cluster of distinct query words, falling back to the earliest span.
 */
export function primarySpanIndex(
  text: string,
  spans: readonly (readonly [number, number])[],
  terms: readonly string[],
): number {
  if (spans.length <= 1) return 0;
  const words = terms.map((term) => term.replaceAll("\0", "").toLowerCase()).filter(Boolean);
  if (words.length <= 1) return 0;

  const phrase = words.join(" ");
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span) continue;
    const slice = text.slice(span[0], span[1]).toLowerCase().replace(/\s+/g, " ");
    if (slice.includes(phrase)) return i;
  }

  let bestIndex = 0;
  let bestDistinct = 0;
  let bestChars = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const first = spans[i];
    if (!first) continue;
    const windowStart = first[0];
    const seen = new Set<string>();
    let chars = 0;
    for (let j = i; j < spans.length; j += 1) {
      const next = spans[j];
      if (!next || next[1] - windowStart > 80) break;
      const slice = text.slice(next[0], next[1]).toLowerCase();
      chars += next[1] - next[0];
      for (const word of words) {
        if (slice.includes(word)) seen.add(word);
      }
    }
    if (seen.size > bestDistinct || (seen.size === bestDistinct && chars > bestChars)) {
      bestIndex = i;
      bestDistinct = seen.size;
      bestChars = chars;
    }
  }
  return bestIndex;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

function shouldSkipElement(element: Element): boolean {
  return (
    SKIP_TAGS.has(element.tagName.toUpperCase()) ||
    element.getAttribute("aria-hidden") === "true" ||
    element.hasAttribute("data-highlight-ignore") ||
    element.classList.contains("sr-only")
  );
}

/** Collects DOM `Range`s for every visible match of `terms` inside `root`, plus the best anchor index. */
export function collectSearchMatches(
  root: HTMLElement,
  terms: readonly string[],
): { ranges: Range[]; primaryIndex: number } {
  const chunks: string[] = [];
  const segments: TextSegment[] = [];
  let offset = 0;

  const pushBreak = () => {
    if (offset > 0 && chunks.at(-1) !== "\0") {
      chunks.push("\0");
      offset += 1;
    }
  };

  const walk = (node: Node) => {
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        const textNode = child as Text;
        const value = textNode.data;
        if (value.length === 0) continue;
        const start = offset;
        chunks.push(value);
        offset += value.length;
        segments.push({ node: textNode, start, end: offset });
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const element = child as Element;
        if (shouldSkipElement(element)) continue;
        const isBreak = BREAK_TAGS.has(element.tagName.toUpperCase());
        if (isBreak) pushBreak();
        walk(element);
        if (isBreak) pushBreak();
      }
    }
  };
  walk(root);

  if (segments.length === 0) return { ranges: [], primaryIndex: 0 };
  const fullText = chunks.join("");
  const spans = findTermSpans(fullText, terms);
  if (spans.length === 0) return { ranges: [], primaryIndex: 0 };

  const targetSpanIndex = primarySpanIndex(fullText, spans, terms);
  const ranges: Range[] = [];
  let primaryIndex = 0;
  let segIndex = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span) continue;
    const [start, end] = span;
    while (segIndex < segments.length && (segments[segIndex]?.end ?? 0) <= start) {
      segIndex += 1;
    }
    const startSeg = segments[segIndex];
    if (!startSeg || start < startSeg.start) continue;

    let endIndex = segIndex;
    while (endIndex < segments.length && (segments[endIndex]?.end ?? 0) < end) {
      endIndex += 1;
    }
    const endSeg = segments[endIndex];
    if (!endSeg || end < endSeg.start) continue;

    const range = document.createRange();
    range.setStart(startSeg.node, start - startSeg.start);
    range.setEnd(endSeg.node, end - endSeg.start);
    if (i === targetSpanIndex) primaryIndex = ranges.length;
    ranges.push(range);
  }
  return { ranges, primaryIndex };
}
