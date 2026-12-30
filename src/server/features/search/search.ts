import path from "node:path";
import type { SearchHighlight, SearchHit, SearchResponse } from "../../../shared/atlas.ts";
import type { ScannedFileText } from "../../shared/model.ts";

const MAX_HITS = 20;
const SNIPPET_LIMIT = 140;
const SNIPPET_LEAD = 36;
const WORD_SNAP = 12;
const HIGHLIGHT_WINDOW = 256;

const MARKDOWN_EXT = new Set([".md", ".mdx", ".markdown"]);
const DATA_EXT = new Set([".csv", ".tsv"]);

type FileTier = 0 | 1 | 2;
type FileSubTier = 0 | 1 | 2;
type MatchTier = 0 | 1 | 2;

interface IndexedDoc {
  nodeId: string;
  nodeName: string;
  nodeKind: "skill" | "doc";
  path: string;
  fileTier: FileTier;
  fileSubTier: FileSubTier;
  text: string;
  lower: string;
  /** False when lowercasing changed UTF-16 code-unit length (e.g. U+0130). */
  sameLength: boolean;
}

interface Candidate {
  doc: IndexedDoc;
  matchTier: MatchTier;
  wholeWord: boolean;
  matchingLines: number;
  lineStart: number;
  lineEnd: number;
  /** Offset in `doc.lower` of the winning match on `[lineStart, lineEnd)`. */
  anchorPos: number;
}

function classifyFile(file: ScannedFileText): { fileTier: FileTier; fileSubTier: FileSubTier } {
  const ext = path.extname(file.path).toLowerCase();
  if (file.kind === "data" || DATA_EXT.has(ext)) {
    return { fileTier: 2, fileSubTier: 0 };
  }
  if (file.kind === "skill" || file.nodeKind === "doc") {
    return { fileTier: 0, fileSubTier: 0 };
  }
  if (MARKDOWN_EXT.has(ext)) {
    return { fileTier: 0, fileSubTier: file.kind === "reference" ? 1 : 2 };
  }
  return { fileTier: 1, fileSubTier: file.kind === "script" ? 0 : 1 };
}

function isWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function onWordBoundary(text: string, start: number, end: number): boolean {
  const leftOk =
    start === 0 || !isWordChar(text.charCodeAt(start)) || !isWordChar(text.charCodeAt(start - 1));
  const rightOk =
    end >= text.length ||
    !isWordChar(text.charCodeAt(end - 1)) ||
    !isWordChar(text.charCodeAt(end));
  return leftOk && rightOk;
}

interface LineMatch {
  pos: number;
  boundary: boolean;
}

/** Finds a term on `[lineStart, lineEnd)`, preferring a whole-word match when `wantBoundary` is true. */
function findInLine(
  lower: string,
  term: string,
  firstPos: number,
  lineEnd: number,
  wantBoundary: boolean,
): LineMatch {
  if (onWordBoundary(lower, firstPos, firstPos + term.length) || !wantBoundary) {
    return { pos: firstPos, boundary: onWordBoundary(lower, firstPos, firstPos + term.length) };
  }
  // Slice only this single line so scanning for another boundary occurrence never walks past lineEnd.
  const line = lower.slice(firstPos, lineEnd);
  let offset = term.length;
  while (offset + term.length <= line.length) {
    const next = line.indexOf(term, offset);
    if (next === -1) break;
    const abs = firstPos + next;
    if (onWordBoundary(lower, abs, abs + term.length)) return { pos: abs, boundary: true };
    offset = next + term.length;
  }
  return { pos: firstPos, boundary: false };
}

function containsAll(lower: string, words: string[]): boolean {
  for (const word of words) {
    if (!lower.includes(word)) return false;
  }
  return true;
}

function matchDoc(
  doc: IndexedDoc,
  phrase: string,
  longestFirst: string[],
  hasDistinctPhrase: boolean,
): Candidate | null {
  const lower = doc.lower;
  const wordCount = longestFirst.length;
  const anchor = longestFirst[0];
  if (!anchor) return null;

  // Locate each word once; these pointers advance monotonically across the file so scanning stays O(N).
  const anchorFirst = lower.indexOf(anchor, 0);
  if (anchorFirst === -1) return null;

  let nextWordPos: number[] | null = null;
  if (wordCount > 1) {
    nextWordPos = new Array<number>(wordCount);
    nextWordPos[0] = anchorFirst;
    for (let i = 1; i < wordCount; i += 1) {
      const p = lower.indexOf(longestFirst[i]!, 0);
      if (p === -1) return null;
      nextWordPos[i] = p;
    }
  }

  let nextPhrasePos = hasDistinctPhrase
    ? lower.indexOf(phrase, Math.max(0, anchorFirst - phrase.length))
    : 0;

  const len = lower.length;
  let allLines = 0;
  let phraseStart = -1;
  let phraseEnd = -1;
  let phrasePos = -1;
  let phraseBoundary: boolean = false;

  let allStart = -1;
  let allEnd = -1;
  let allPos = -1;
  let allBoundary: boolean = false;

  let cursor = anchorFirst;
  while (cursor < len) {
    const pos = lower.indexOf(anchor, cursor);
    if (pos === -1) break;
    const lineStart = lower.lastIndexOf("\n", pos) + 1;
    const nextNl = lower.indexOf("\n", pos + anchor.length);
    const lineEnd = nextNl === -1 ? len : nextNl;
    cursor = nextNl === -1 ? len : nextNl + 1;

    if (nextWordPos !== null) {
      let hasAll = true;
      let exhausted = false;
      for (let i = 1; i < wordCount; i += 1) {
        const word = longestFirst[i]!;
        let p = nextWordPos[i]!;
        if (p < lineStart) {
          p = lower.indexOf(word, lineStart);
          nextWordPos[i] = p;
        }
        if (p === -1) {
          hasAll = false;
          exhausted = true;
          break;
        }
        if (p + word.length > lineEnd) {
          hasAll = false;
        }
      }
      if (exhausted) break;
      if (!hasAll) continue;
    }

    allLines += 1;

    if (hasDistinctPhrase) {
      if (nextPhrasePos !== -1 && nextPhrasePos < lineStart) {
        nextPhrasePos = lower.indexOf(phrase, lineStart);
      }
      if (nextPhrasePos !== -1 && nextPhrasePos + phrase.length <= lineEnd) {
        const phraseHit: LineMatch = findInLine(
          lower,
          phrase,
          nextPhrasePos,
          lineEnd,
          !phraseBoundary,
        );
        if (phraseStart === -1 || (!phraseBoundary && phraseHit.boundary)) {
          phraseStart = lineStart;
          phraseEnd = lineEnd;
          phrasePos = phraseHit.pos;
          phraseBoundary = phraseHit.boundary;
        }
      } else if (phraseStart === -1) {
        const anchorHit: LineMatch = findInLine(lower, anchor, pos, lineEnd, !allBoundary);
        if (allStart === -1 || (!allBoundary && anchorHit.boundary)) {
          allStart = lineStart;
          allEnd = lineEnd;
          allPos = anchorHit.pos;
          allBoundary = anchorHit.boundary;
        }
      }
    } else {
      const singleHit: LineMatch = findInLine(lower, anchor, pos, lineEnd, !phraseBoundary);
      if (phraseStart === -1 || (!phraseBoundary && singleHit.boundary)) {
        phraseStart = lineStart;
        phraseEnd = lineEnd;
        phrasePos = singleHit.pos;
        phraseBoundary = singleHit.boundary;
      }
    }
  }

  if (phraseStart !== -1) {
    return {
      doc,
      matchTier: 0,
      wholeWord: phraseBoundary,
      matchingLines: allLines,
      lineStart: phraseStart,
      lineEnd: phraseEnd,
      anchorPos: phrasePos,
    };
  }
  if (allStart !== -1) {
    return {
      doc,
      matchTier: 1,
      wholeWord: allBoundary,
      matchingLines: allLines,
      lineStart: allStart,
      lineEnd: allEnd,
      anchorPos: allPos,
    };
  }

  // Words are spread across different lines: pick the line with the most distinct query words.
  const lineHits = new Map<
    number,
    { end: number; distinct: number; boundary: boolean; firstPos: number }
  >();
  for (const word of longestFirst) {
    let pos = 0;
    while (pos < len) {
      const found = lower.indexOf(word, pos);
      if (found === -1) break;
      const lineStart = lower.lastIndexOf("\n", found) + 1;
      const nextNl = lower.indexOf("\n", found + word.length);
      const lineEnd = nextNl === -1 ? len : nextNl;
      pos = nextNl === -1 ? len : nextNl + 1;
      const boundary = onWordBoundary(lower, found, found + word.length);
      const existing = lineHits.get(lineStart);
      if (existing) {
        existing.distinct += 1;
        existing.boundary ||= boundary;
        if (found < existing.firstPos) existing.firstPos = found;
      } else {
        lineHits.set(lineStart, { end: lineEnd, distinct: 1, boundary, firstPos: found });
      }
    }
  }

  let bestStart = 0;
  let bestEnd = 0;
  let bestPos = 0;
  let bestDistinct = 0;
  let bestBoundary = false;
  for (const [lineStart, info] of lineHits) {
    const better =
      info.distinct > bestDistinct ||
      (info.distinct === bestDistinct && info.boundary && !bestBoundary) ||
      (info.distinct === bestDistinct && info.boundary === bestBoundary && lineStart < bestStart);
    if (bestDistinct === 0 || better) {
      bestStart = lineStart;
      bestEnd = info.end;
      bestPos = info.firstPos;
      bestDistinct = info.distinct;
      bestBoundary = info.boundary;
    }
  }

  return {
    doc,
    matchTier: 2,
    wholeWord: bestBoundary,
    matchingLines: lineHits.size,
    lineStart: bestStart,
    lineEnd: bestEnd,
    anchorPos: bestPos,
  };
}

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  let pos = text.indexOf("\n");
  while (pos !== -1 && pos < offset) {
    line += 1;
    pos = text.indexOf("\n", pos + 1);
  }
  return line;
}

function sliceLineNumber(text: string, targetLine: number): string {
  let start = 0;
  let current = 1;
  while (current < targetLine) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) return "";
    start = nl + 1;
    current += 1;
  }
  let end = text.indexOf("\n", start);
  if (end === -1) end = text.length;
  if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
  return text.slice(start, end);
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

function findHighlights(
  line: string,
  patterns: string[],
  anchorPhrase: string | null,
): { spans: SearchHighlight[]; anchor: SearchHighlight | null } {
  const lower = line.toLowerCase();
  const sameLength = lower.length === line.length;
  const map = sameLength ? null : buildLowerMap(line);
  const toOriginal = (start: number, end: number): SearchHighlight =>
    map ? [map.starts[start] ?? 0, map.ends[end - 1] ?? line.length] : [start, end];

  const raw: SearchHighlight[] = [];
  for (const pattern of patterns) {
    let pos = lower.indexOf(pattern, 0);
    while (pos !== -1) {
      raw.push(toOriginal(pos, pos + pattern.length));
      pos = lower.indexOf(pattern, pos + pattern.length);
    }
  }
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const spans: SearchHighlight[] = [];
  for (const span of raw) {
    const prev = spans.at(-1);
    if (prev && span[0] <= prev[1]) {
      prev[1] = Math.max(prev[1], span[1]);
    } else {
      spans.push([span[0], span[1]]);
    }
  }

  let anchor: SearchHighlight | null = spans[0] ?? null;
  if (anchorPhrase !== null) {
    const pos = lower.indexOf(anchorPhrase, 0);
    if (pos !== -1) anchor = toOriginal(pos, pos + anchorPhrase.length);
  }
  return { spans, anchor };
}

/** Maps an offset in `original.toLowerCase()` back to its original index without allocating an index array. */
function lowerOffsetToOriginal(original: string, targetLowerOffset: number): number {
  let loweredLen = 0;
  for (let i = 0; i < original.length; i += 1) {
    if (loweredLen >= targetLowerOffset) return i;
    const code = original.charCodeAt(i);
    if (code <= 0x7f) {
      loweredLen += 1;
      continue;
    }
    const step = isHighSurrogate(code) && i + 1 < original.length ? 2 : 1;
    loweredLen += original.slice(i, i + step).toLowerCase().length;
    if (step === 2) i += 1;
  }
  return original.length;
}

function buildSnippet(
  rawLine: string,
  patterns: string[],
  anchorPhrase: string | null,
  anchorLowerOffset: number,
  sameLength: boolean,
): { snippet: string; highlights: SearchHighlight[] } {
  // Bound highlight scanning to a window around the match so a 1 MB minified line stays sub-millisecond.
  let workLine = rawLine;
  let clippedLeft = false;
  let clippedRight = false;
  if (rawLine.length > HIGHLIGHT_WINDOW * 2) {
    const anchorOrig = sameLength
      ? anchorLowerOffset
      : lowerOffsetToOriginal(rawLine, anchorLowerOffset);
    let sliceStart = Math.max(0, anchorOrig - HIGHLIGHT_WINDOW);
    let sliceEnd = Math.min(rawLine.length, anchorOrig + HIGHLIGHT_WINDOW);
    if (sliceStart > 0 && isLowSurrogate(rawLine.charCodeAt(sliceStart))) sliceStart += 1;
    if (sliceEnd < rawLine.length && isHighSurrogate(rawLine.charCodeAt(sliceEnd - 1))) {
      sliceEnd -= 1;
    }
    clippedLeft = sliceStart > 0;
    clippedRight = sliceEnd < rawLine.length;
    workLine = rawLine.slice(sliceStart, sliceEnd);
  }

  const trimmed = clippedLeft && clippedRight ? workLine : workLine.trim();
  const { spans, anchor } = findHighlights(trimmed, patterns, anchorPhrase);
  if (trimmed.length <= SNIPPET_LIMIT) {
    const prefix = clippedLeft ? "…" : "";
    const suffix = clippedRight ? "…" : "";
    const shift = prefix.length;
    const highlights: SearchHighlight[] =
      shift === 0 ? spans : spans.map(([start, end]) => [start + shift, end + shift]);
    return { snippet: `${prefix}${trimmed}${suffix}`, highlights };
  }

  const [anchorStart, anchorEnd] = anchor ?? [0, 0];
  let winStart = Math.max(0, anchorStart - SNIPPET_LEAD);
  let winEnd = Math.min(trimmed.length, winStart + SNIPPET_LIMIT);
  if (winStart > 0) {
    const space = trimmed.indexOf(" ", winStart);
    if (space !== -1 && space - winStart <= WORD_SNAP && space + 1 <= anchorStart) {
      winStart = space + 1;
    }
  }
  if (winEnd < trimmed.length) {
    const space = trimmed.lastIndexOf(" ", winEnd);
    if (space !== -1 && winEnd - space <= WORD_SNAP && space >= anchorEnd) {
      winEnd = space;
    }
  }
  if (winStart > 0 && isLowSurrogate(trimmed.charCodeAt(winStart))) winStart += 1;
  if (winEnd < trimmed.length && isHighSurrogate(trimmed.charCodeAt(winEnd - 1))) winEnd -= 1;
  while (winStart < anchorStart && trimmed[winStart] === " ") winStart += 1;
  while (winEnd > anchorEnd && trimmed[winEnd - 1] === " ") winEnd -= 1;

  const prefix = clippedLeft || winStart > 0 ? "…" : "";
  const suffix = clippedRight || winEnd < trimmed.length ? "…" : "";
  const shift = prefix.length - winStart;
  const snippet = `${prefix}${trimmed.slice(winStart, winEnd)}${suffix}`;

  const highlights: SearchHighlight[] = [];
  for (const [start, end] of spans) {
    const clippedStart = Math.max(start, winStart);
    const clippedEnd = Math.min(end, winEnd);
    if (clippedStart < clippedEnd) {
      highlights.push([clippedStart + shift, clippedEnd + shift]);
    }
  }
  return { snippet, highlights };
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    a.matchTier - b.matchTier ||
    a.doc.fileTier - b.doc.fileTier ||
    a.doc.fileSubTier - b.doc.fileSubTier ||
    Number(b.wholeWord) - Number(a.wholeWord) ||
    b.matchingLines - a.matchingLines ||
    a.doc.nodeName.localeCompare(b.doc.nodeName) ||
    a.doc.path.localeCompare(b.doc.path)
  );
}

export class SearchIndex {
  private readonly docs: IndexedDoc[];

  constructor(files: ScannedFileText[]) {
    this.docs = files
      .map((file) => {
        const lower = file.text.toLowerCase();
        const { fileTier, fileSubTier } = classifyFile(file);
        return {
          nodeId: file.nodeId,
          nodeName: file.nodeName,
          nodeKind: file.nodeKind,
          path: file.path,
          fileTier,
          fileSubTier,
          text: file.text,
          lower,
          sameLength: lower.length === file.text.length,
        };
      })
      .sort(
        (a, b) =>
          a.fileTier - b.fileTier ||
          a.fileSubTier - b.fileSubTier ||
          a.nodeName.localeCompare(b.nodeName) ||
          a.path.localeCompare(b.path),
      );
  }

  search(query: string): SearchResponse {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return { hits: [], truncated: false };
    const phrase = words.join(" ");
    const uniqueWords = [...new Set(words)];
    const longestFirst = [...uniqueWords].sort((a, b) => b.length - a.length);
    const hasDistinctPhrase = phrase !== uniqueWords[0];

    const candidates: Candidate[] = [];
    let exactAtPrevTiers = 0;
    let currentTier: FileTier = 0;
    let stoppedEarlyAt = -1;

    for (let i = 0; i < this.docs.length; i += 1) {
      const doc = this.docs[i]!;
      // Docs are sorted by fileTier; once earlier tiers hold MAX_HITS exact matches, no later tier can enter top MAX_HITS.
      if (doc.fileTier > currentTier) {
        if (exactAtPrevTiers >= MAX_HITS) {
          stoppedEarlyAt = i;
          break;
        }
        currentTier = doc.fileTier;
      }
      const match = matchDoc(doc, phrase, longestFirst, hasDistinctPhrase);
      if (!match) continue;
      candidates.push(match);
      if (match.matchTier === 0) exactAtPrevTiers += 1;
    }

    candidates.sort(compareCandidates);
    let truncated = candidates.length > MAX_HITS;
    if (!truncated && stoppedEarlyAt !== -1) {
      for (let i = stoppedEarlyAt; i < this.docs.length; i += 1) {
        if (containsAll(this.docs[i]!.lower, longestFirst)) {
          truncated = true;
          break;
        }
      }
    }

    const patterns = hasDistinctPhrase ? [phrase, ...uniqueWords] : uniqueWords;
    const hits: SearchHit[] = candidates.slice(0, MAX_HITS).map((candidate) => {
      const { doc } = candidate;
      const line = lineNumberAt(doc.lower, candidate.lineStart);
      let rawLine: string;
      if (doc.sameLength) {
        let end = candidate.lineEnd;
        if (end > candidate.lineStart && doc.text.charCodeAt(end - 1) === 13) end -= 1;
        rawLine = doc.text.slice(candidate.lineStart, end);
      } else {
        rawLine = sliceLineNumber(doc.text, line);
      }
      const { snippet, highlights } = buildSnippet(
        rawLine,
        patterns,
        candidate.matchTier === 0 && hasDistinctPhrase ? phrase : null,
        candidate.anchorPos - candidate.lineStart,
        doc.sameLength,
      );
      return {
        nodeId: doc.nodeId,
        nodeName: doc.nodeName,
        nodeKind: doc.nodeKind,
        path: doc.path,
        line,
        snippet,
        highlights,
        moreLines: Math.max(0, candidate.matchingLines - 1),
      };
    });

    return { hits, truncated };
  }
}
