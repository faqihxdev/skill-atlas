import { findHighlightSpans, indexOfAllowed, isShortWord } from "../../../shared/searchMatch.ts";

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

/** Splits a user search string into normalized lowercase query words. */
export function queryTerms(query: string): string[] {
  return query.replaceAll("\0", " ").toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Finds merged `[start, end)` spans in `text` for every matching search phrase and query word,
 * mirroring the server's whole-word and short-word rules so highlights match search results.
 */
export function findTermSpans(text: string, terms: readonly string[]): [number, number][] {
  const words = terms.map((term) => term.replaceAll("\0", "").toLowerCase()).filter(Boolean);
  return findHighlightSpans(text, words).spans;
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
  const phraseLeftReq = isShortWord(words[0] ?? "");
  const phraseRightReq = isShortWord(words.at(-1) ?? "");
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    if (!span) continue;
    const slice = text.slice(span[0], span[1]).toLowerCase().replace(/\s+/g, " ");
    if (indexOfAllowed(slice, phrase, 0, phraseLeftReq, phraseRightReq) !== -1) return i;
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
        const short = isShortWord(word);
        if (indexOfAllowed(slice, word, 0, short, short) !== -1) seen.add(word);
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
