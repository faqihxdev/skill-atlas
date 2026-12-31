import path from "node:path";
import type { SearchHighlight, SearchHit, SearchResponse } from "../../../shared/atlas.ts";
import {
  findHighlightSpans,
  hasLeftBoundary,
  hasRightBoundary,
  indexOfAllowed,
  isHighSurrogate,
  isLowSurrogate,
  isShortWord,
  onWordBoundary,
} from "../../../shared/searchMatch.ts";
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
  /** True only when the query phrase (or single word) itself matched on word boundaries. */
  exactPhrase: boolean;
  matchingLines: number;
  lineStart: number;
  lineEnd: number;
  /** Offset in `doc.lower` of the winning match on `[lineStart, lineEnd)`. */
  anchorPos: number;
  /** Length in `doc.lower` of the winning match starting at `anchorPos`. */
  anchorLen: number;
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

interface LineMatch {
  pos: number;
  boundary: boolean;
}

/** Finds an allowed match on `[firstPos, lineEnd)`, preferring a whole-word match when `wantBoundary` is true. */
function findInLine(
  lower: string,
  term: string,
  firstPos: number,
  lineEnd: number,
  wantBoundary: boolean,
  requireLeft: boolean,
  requireRight: boolean,
): LineMatch {
  const firstBoundary = onWordBoundary(lower, firstPos, firstPos + term.length);
  if (firstBoundary || !wantBoundary || (requireLeft && requireRight)) {
    return { pos: firstPos, boundary: firstBoundary };
  }
  let pos = indexOfAllowed(lower, term, firstPos + 1, requireLeft, requireRight);
  while (pos !== -1 && pos + term.length <= lineEnd) {
    if (onWordBoundary(lower, pos, pos + term.length)) return { pos, boundary: true };
    pos = indexOfAllowed(lower, term, pos + 1, requireLeft, requireRight);
  }
  return { pos: firstPos, boundary: false };
}

function containsAll(lower: string, words: string[]): boolean {
  for (const word of words) {
    const short = isShortWord(word);
    if (indexOfAllowed(lower, word, 0, short, short) === -1) return false;
  }
  return true;
}

function hasWholeWords(lower: string, words: readonly string[]): boolean {
  for (const word of words) {
    if (indexOfAllowed(lower, word, 0, true, true) === -1) return false;
  }
  return true;
}

function matchDoc(
  doc: IndexedDoc,
  phrase: string,
  words: string[],
  longestFirst: string[],
  hasDistinctPhrase: boolean,
): Candidate | null {
  const lower = doc.lower;
  const wordCount = longestFirst.length;
  const anchor = longestFirst[0];
  if (!anchor) return null;
  const anchorShort = isShortWord(anchor);
  const phraseLeftReq = isShortWord(words[0] ?? "");
  const phraseRightReq = isShortWord(words.at(-1) ?? "");

  // Locate each word once; these pointers advance monotonically across the file so scanning stays O(N).
  const anchorFirst = indexOfAllowed(lower, anchor, 0, anchorShort, anchorShort);
  if (anchorFirst === -1) return null;

  let nextWordPos: number[] | null = null;
  if (wordCount > 1) {
    nextWordPos = new Array<number>(wordCount);
    nextWordPos[0] = anchorFirst;
    for (let i = 1; i < wordCount; i += 1) {
      const word = longestFirst[i]!;
      const short = isShortWord(word);
      const p = indexOfAllowed(lower, word, 0, short, short);
      if (p === -1) return null;
      nextWordPos[i] = p;
    }
  }

  let nextPhrasePos = hasDistinctPhrase
    ? indexOfAllowed(
        lower,
        phrase,
        Math.max(0, anchorFirst - phrase.length),
        phraseLeftReq,
        phraseRightReq,
      )
    : 0;

  const len = lower.length;
  let allLines = 0;
  let phraseStart = -1;
  let phraseEnd = -1;
  let phrasePos = -1;
  let phraseBoundary = false;

  let allStart = -1;
  let allEnd = -1;
  let allPos = -1;
  let allBoundary = false;

  let cursor = anchorFirst;
  while (cursor < len) {
    const pos = indexOfAllowed(lower, anchor, cursor, anchorShort, anchorShort);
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
        const short = isShortWord(word);
        let p = nextWordPos[i]!;
        if (p < lineStart) {
          p = indexOfAllowed(lower, word, lineStart, short, short);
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
        nextPhrasePos = indexOfAllowed(lower, phrase, lineStart, phraseLeftReq, phraseRightReq);
      }
      if (nextPhrasePos !== -1 && nextPhrasePos + phrase.length <= lineEnd) {
        const phraseHit: LineMatch = findInLine(
          lower,
          phrase,
          nextPhrasePos,
          lineEnd,
          !phraseBoundary,
          phraseLeftReq,
          phraseRightReq,
        );
        if (phraseStart === -1 || (!phraseBoundary && phraseHit.boundary)) {
          phraseStart = lineStart;
          phraseEnd = lineEnd;
          phrasePos = phraseHit.pos;
          phraseBoundary = phraseHit.boundary;
        }
      }
      // Keep scanning for a whole-word all-words line until a whole-word phrase is found, so an
      // earlier substring phrase never hides a whole-word match later in the file.
      if (!phraseBoundary && (!allBoundary || allStart === -1)) {
        const anchorHit = findInLine(
          lower,
          anchor,
          pos,
          lineEnd,
          !allBoundary,
          anchorShort,
          anchorShort,
        );
        let lineWhole = anchorHit.boundary;
        if (lineWhole && nextWordPos !== null) {
          for (let i = 1; i < wordCount; i += 1) {
            const word = longestFirst[i]!;
            const short = isShortWord(word);
            const hit = findInLine(lower, word, nextWordPos[i]!, lineEnd, true, short, short);
            if (!hit.boundary) {
              lineWhole = false;
              break;
            }
          }
        }
        if (allStart === -1 || (!allBoundary && lineWhole)) {
          allStart = lineStart;
          allEnd = lineEnd;
          allPos = anchorHit.pos;
          allBoundary = lineWhole;
        }
      }
    } else {
      const singleHit: LineMatch = findInLine(
        lower,
        anchor,
        pos,
        lineEnd,
        !phraseBoundary,
        anchorShort,
        anchorShort,
      );
      if (phraseStart === -1 || (!phraseBoundary && singleHit.boundary)) {
        phraseStart = lineStart;
        phraseEnd = lineEnd;
        phrasePos = singleHit.pos;
        phraseBoundary = singleHit.boundary;
      }
    }
  }

  if (phraseStart !== -1 && (phraseBoundary || !allBoundary)) {
    return {
      doc,
      matchTier: 0,
      wholeWord: phraseBoundary || hasWholeWords(lower, longestFirst),
      exactPhrase: phraseBoundary,
      matchingLines: allLines,
      lineStart: phraseStart,
      lineEnd: phraseEnd,
      anchorPos: phrasePos,
      anchorLen: hasDistinctPhrase ? phrase.length : anchor.length,
    };
  }
  if (allStart !== -1) {
    return {
      doc,
      matchTier: 1,
      wholeWord: allBoundary || hasWholeWords(lower, longestFirst),
      exactPhrase: false,
      matchingLines: allLines,
      lineStart: allStart,
      lineEnd: allEnd,
      anchorPos: allPos,
      anchorLen: anchor.length,
    };
  }

  // Words are spread across different lines: pick the line with the most distinct query words,
  // preferring whole-word matches and tracking whether every query word matched whole-word.
  const lineHits = new Map<
    number,
    { end: number; distinct: number; wholeDistinct: number; firstPos: number; firstLen: number }
  >();
  let allWordsWhole = true;
  for (const word of longestFirst) {
    const short = isShortWord(word);
    let wordHasWhole = false;
    let pos = 0;
    while (pos < len) {
      const found = indexOfAllowed(lower, word, pos, short, short);
      if (found === -1) break;
      const lineStart = lower.lastIndexOf("\n", found) + 1;
      const nextNl = lower.indexOf("\n", found + word.length);
      const lineEnd = nextNl === -1 ? len : nextNl;
      pos = nextNl === -1 ? len : nextNl + 1;
      const hit = findInLine(lower, word, found, lineEnd, true, short, short);
      if (hit.boundary) wordHasWhole = true;
      const existing = lineHits.get(lineStart);
      if (existing) {
        existing.distinct += 1;
        if (hit.boundary) existing.wholeDistinct += 1;
        if (hit.pos < existing.firstPos) {
          existing.firstPos = hit.pos;
          existing.firstLen = word.length;
        }
      } else {
        lineHits.set(lineStart, {
          end: lineEnd,
          distinct: 1,
          wholeDistinct: hit.boundary ? 1 : 0,
          firstPos: hit.pos,
          firstLen: word.length,
        });
      }
    }
    if (!wordHasWhole) allWordsWhole = false;
  }

  let bestStart = 0;
  let bestEnd = 0;
  let bestPos = 0;
  let bestLen = 0;
  let bestDistinct = 0;
  let bestWholeDistinct = 0;
  for (const [lineStart, info] of lineHits) {
    const better =
      info.wholeDistinct > bestWholeDistinct ||
      (info.wholeDistinct === bestWholeDistinct && info.distinct > bestDistinct) ||
      (info.wholeDistinct === bestWholeDistinct &&
        info.distinct === bestDistinct &&
        lineStart < bestStart);
    if (bestDistinct === 0 || better) {
      bestStart = lineStart;
      bestEnd = info.end;
      bestPos = info.firstPos;
      bestLen = info.firstLen;
      bestDistinct = info.distinct;
      bestWholeDistinct = info.wholeDistinct;
    }
  }

  return {
    doc,
    matchTier: 2,
    wholeWord: allWordsWhole,
    exactPhrase: false,
    matchingLines: lineHits.size,
    lineStart: bestStart,
    lineEnd: bestEnd,
    anchorPos: bestPos,
    anchorLen: bestLen,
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
  words: readonly string[],
  anchorLowerOffset: number,
  anchorLowerLen: number,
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
    const anchorOrigEnd = sameLength
      ? Math.min(rawLine.length, anchorLowerOffset + anchorLowerLen)
      : lowerOffsetToOriginal(rawLine, anchorLowerOffset + anchorLowerLen);
    let sliceStart = Math.max(0, anchorOrig - HIGHLIGHT_WINDOW);
    let sliceEnd = Math.min(rawLine.length, Math.max(anchorOrigEnd, anchorOrig + HIGHLIGHT_WINDOW));
    if (sliceStart > 0 && isLowSurrogate(rawLine.charCodeAt(sliceStart))) sliceStart += 1;
    const origSliceStart = sliceStart;
    // Never start or end the window mid-word, which could turn a cut tail like `gui` into `ui`.
    while (sliceStart > 0 && sliceStart < anchorOrig && !hasLeftBoundary(rawLine, sliceStart)) {
      sliceStart += 1;
    }
    if (sliceStart > 0 && !hasLeftBoundary(rawLine, sliceStart)) {
      sliceStart = origSliceStart;
    }
    if (sliceEnd < rawLine.length && isHighSurrogate(rawLine.charCodeAt(sliceEnd - 1))) {
      sliceEnd -= 1;
    }
    const origSliceEnd = sliceEnd;
    while (
      sliceEnd < rawLine.length &&
      sliceEnd > anchorOrigEnd &&
      !hasRightBoundary(rawLine, sliceEnd)
    ) {
      sliceEnd -= 1;
    }
    // Keep the original cut on unbroken tokens (hex, encoded data) so the match itself is never sliced out.
    if (sliceEnd < rawLine.length && !hasRightBoundary(rawLine, sliceEnd)) {
      sliceEnd = origSliceEnd;
    }
    clippedLeft = sliceStart > 0;
    clippedRight = sliceEnd < rawLine.length;
    workLine = rawLine.slice(sliceStart, sliceEnd);
  }

  const trimmed = clippedLeft && clippedRight ? workLine : workLine.trim();
  const { spans, anchor } = findHighlightSpans(trimmed, words);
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
    Number(b.wholeWord) - Number(a.wholeWord) ||
    a.matchTier - b.matchTier ||
    Number(b.exactPhrase) - Number(a.exactPhrase) ||
    a.doc.fileTier - b.doc.fileTier ||
    a.doc.fileSubTier - b.doc.fileSubTier ||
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
      // Docs are sorted by fileTier; once earlier tiers hold MAX_HITS whole-word exact matches,
      // no later tier can enter top MAX_HITS.
      if (doc.fileTier > currentTier) {
        if (exactAtPrevTiers >= MAX_HITS) {
          stoppedEarlyAt = i;
          break;
        }
        currentTier = doc.fileTier;
      }
      const match = matchDoc(doc, phrase, words, longestFirst, hasDistinctPhrase);
      if (!match) continue;
      candidates.push(match);
      if (match.exactPhrase) exactAtPrevTiers += 1;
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
        words,
        candidate.anchorPos - candidate.lineStart,
        candidate.anchorLen,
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
