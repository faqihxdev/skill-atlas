/** Words up to this length only match on whole-word boundaries, preventing substring noise. */
const SHORT_WORD_MAX = 3;

function isWordChar(code: number): boolean {
  // Treat `_` as a word separator alongside `-` and `/` so identifiers like `mcp_servers` match `mcp`.
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isShortWord(word: string): boolean {
  return word.length <= SHORT_WORD_MAX;
}

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function hasLeftBoundary(text: string, start: number): boolean {
  return (
    start === 0 || !isWordChar(text.charCodeAt(start)) || !isWordChar(text.charCodeAt(start - 1))
  );
}

export function hasRightBoundary(text: string, end: number): boolean {
  return (
    end >= text.length || !isWordChar(text.charCodeAt(end - 1)) || !isWordChar(text.charCodeAt(end))
  );
}

export function onWordBoundary(text: string, start: number, end: number): boolean {
  return hasLeftBoundary(text, start) && hasRightBoundary(text, end);
}

/** Finds the next occurrence of `term` at or after `from` satisfying required edge boundaries. */
export function indexOfAllowed(
  lower: string,
  term: string,
  from: number,
  requireLeft: boolean,
  requireRight: boolean,
): number {
  let pos = lower.indexOf(term, from);
  if (!requireLeft && !requireRight) return pos;
  while (pos !== -1) {
    const end = pos + term.length;
    if (
      (!requireLeft || hasLeftBoundary(lower, pos)) &&
      (!requireRight || hasRightBoundary(lower, end))
    ) {
      return pos;
    }
    pos = lower.indexOf(term, pos + 1);
  }
  return -1;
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

interface PatternSpec {
  text: string;
  requireLeft: boolean;
  requireRight: boolean;
}

/**
 * Finds merged `[start, end)` highlight spans in `text` for normalized lowercase `words`.
 * Short words (`<= 3` chars) only highlight on whole-word boundaries; longer words prefer
 * whole-word occurrences when present in `text`, falling back to substring matches otherwise.
 */
export function findHighlightSpans(
  text: string,
  words: readonly string[],
): { spans: [number, number][]; anchor: [number, number] | null } {
  if (words.length === 0 || text.length === 0) return { spans: [], anchor: null };
  const phrase = words.join(" ");
  const unique = [...new Set(words)];
  const hasDistinctPhrase = phrase !== unique[0];

  const patterns: PatternSpec[] = [];
  if (hasDistinctPhrase) {
    const first = words[0] ?? "";
    const last = words.at(-1) ?? "";
    patterns.push({
      text: phrase,
      requireLeft: isShortWord(first),
      requireRight: isShortWord(last),
    });
  }
  for (const word of unique) {
    const short = isShortWord(word);
    patterns.push({ text: word, requireLeft: short, requireRight: short });
  }

  const lower = text.toLowerCase();
  const sameLength = lower.length === text.length;
  const map = sameLength ? null : buildLowerMap(text);
  const toOriginal = (start: number, end: number): [number, number] =>
    map ? [map.starts[start] ?? 0, map.ends[end - 1] ?? text.length] : [start, end];

  const raw: [number, number][] = [];
  let phraseAnchor: [number, number] | null = null;

  for (let i = 0; i < patterns.length; i += 1) {
    const pattern = patterns[i]!;
    const whole: [number, number][] = [];
    const sub: [number, number][] = [];
    let pos = indexOfAllowed(lower, pattern.text, 0, pattern.requireLeft, pattern.requireRight);
    while (pos !== -1) {
      const end = pos + pattern.text.length;
      if (onWordBoundary(lower, pos, end)) {
        whole.push(toOriginal(pos, end));
      } else {
        sub.push(toOriginal(pos, end));
      }
      pos = indexOfAllowed(lower, pattern.text, end, pattern.requireLeft, pattern.requireRight);
    }
    const chosen = whole.length > 0 ? whole : sub;
    if (i === 0 && hasDistinctPhrase && chosen[0]) {
      phraseAnchor = chosen[0];
    }
    for (const span of chosen) raw.push(span);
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

  return { spans, anchor: phraseAnchor ?? spans[0] ?? null };
}
