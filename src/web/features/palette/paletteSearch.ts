import type { SearchHighlight } from "../../../shared/atlas.ts";
import { primarySpanIndex } from "../../shared/utils/searchHighlight.ts";

const MIN_TYPO_LENGTH = 4;
/** Longest word or path segment kept whole when snapping a trimmed snippet's start. */
const SNIPPET_WORD_LIMIT = 36;

/** Splits a label into lowercase alphanumeric tokens long enough for 1-typo matching. */
export function nameTokens(labelLower: string): string[] {
  const tokens = labelLower.split(/[^a-z0-9]+/).filter((token) => token.length >= MIN_TYPO_LENGTH);
  if (labelLower.length >= MIN_TYPO_LENGTH && !tokens.includes(labelLower)) {
    tokens.push(labelLower);
  }
  return tokens;
}

/**
 * True when two lowercase strings are within Damerau-Levenshtein distance 1: equal, one
 * substitution, one adjacent transposition ("worklfow" vs "workflow"), or one insertion/deletion
 * ("browsr" vs "browser").
 */
export function damerauLevenshteinAtMostOne(a: string, b: string): boolean {
  if (a === b) return true;
  const lenA = a.length;
  const lenB = b.length;
  const diff = lenA - lenB;
  if (diff < -1 || diff > 1) return false;

  if (diff === 0) {
    let i = 0;
    while (i < lenA && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
    // One adjacent transposition: swap i and i+1, rest identical.
    if (
      i + 1 < lenA &&
      a.charCodeAt(i) === b.charCodeAt(i + 1) &&
      a.charCodeAt(i + 1) === b.charCodeAt(i)
    ) {
      return a.slice(i + 2) === b.slice(i + 2);
    }
    // One substitution: rest identical after i.
    return a.slice(i + 1) === b.slice(i + 1);
  }

  const shorter = diff < 0 ? a : b;
  const longer = diff < 0 ? b : a;
  let i = 0;
  while (i < shorter.length && shorter.charCodeAt(i) === longer.charCodeAt(i)) i += 1;
  return shorter.slice(i) === longer.slice(i + 1);
}

/**
 * Checks whether a single query word matches an item's haystack directly or sits within 1 typo
 * of any name token (both at least 4 characters).
 */
export function wordMatchesWithTypo(
  word: string,
  haystack: string,
  tokens: readonly string[],
): boolean {
  if (haystack.includes(word)) return true;
  if (word.length < MIN_TYPO_LENGTH) return false;
  return tokens.some((token) => damerauLevenshteinAtMostOne(word, token));
}

function lastSepIndex(text: string, from: number): number {
  return Math.max(text.lastIndexOf("/", from), text.lastIndexOf("\\", from));
}

function nextSepIndex(text: string, from: number): number {
  const slash = text.indexOf("/", from);
  const backslash = text.indexOf("\\", from);
  if (slash === -1) return backslash;
  if (backslash === -1) return slash;
  return Math.min(slash, backslash);
}

/** Strips outer markdown table pipes (`|`) from a snippet while keeping highlight spans exact. */
function stripOuterTablePipes(
  raw: string,
  rawHighlights: SearchHighlight[],
): { text: string; highlights: SearchHighlight[] } {
  let text = raw;
  let highlights = rawHighlights;

  const ellipsisPipe = /^…[ \t]*\|[ \t|]*/.exec(text);
  if (ellipsisPipe) {
    const removed = ellipsisPipe[0].length;
    const prefix = "… ";
    const nextText = `${prefix}${text.slice(removed)}`;
    if (nextText.length > prefix.length) {
      const shift = prefix.length - removed;
      highlights = highlights.flatMap(([s, e]): SearchHighlight[] => {
        if (e <= removed) return [];
        return [[Math.max(prefix.length, s + shift), e + shift]];
      });
      text = nextText;
    }
  } else {
    const leadMatch = /^[ \t]*\|[ \t|]*/.exec(text);
    if (leadMatch) {
      const lead = leadMatch[0].length;
      if (lead < text.length) {
        text = text.slice(lead);
        highlights = highlights.flatMap(([s, e]): SearchHighlight[] => {
          const ns = Math.max(0, s - lead);
          const ne = Math.max(0, e - lead);
          return ns < ne ? [[ns, ne]] : [];
        });
      }
    }
  }

  const trailEllipsisPipe = /[ \t|]*\|[ \t]*…$/.exec(text);
  if (trailEllipsisPipe) {
    const cutAt = text.length - trailEllipsisPipe[0].length;
    if (cutAt > 0) {
      text = `${text.slice(0, cutAt)}…`;
      highlights = highlights.flatMap(([s, e]): SearchHighlight[] => {
        const ns = Math.min(cutAt, s);
        const ne = Math.min(cutAt, e);
        return ns < ne ? [[ns, ne]] : [];
      });
    }
  } else {
    const trailMatch = /[ \t|]*\|[ \t]*$/.exec(text);
    if (trailMatch) {
      const nextLen = text.length - trailMatch[0].length;
      if (nextLen > 0) {
        text = text.slice(0, nextLen);
        highlights = highlights.flatMap(([s, e]): SearchHighlight[] => {
          const ns = Math.min(nextLen, s);
          const ne = Math.min(nextLen, e);
          return ns < ne ? [[ns, ne]] : [];
        });
      }
    }
  }

  return { text, highlights };
}

function snippetStart(text: string, anchorStart: number, targetStart: number): number {
  const nextSpace = text.indexOf(" ", targetStart);
  if (nextSpace !== -1 && nextSpace + 1 < anchorStart && nextSpace - targetStart <= 24) {
    return nextSpace + 1;
  }
  const ownSpace = text.lastIndexOf(" ", targetStart) + 1;
  if (anchorStart - ownSpace <= SNIPPET_WORD_LIMIT && targetStart - ownSpace <= 16) {
    return ownSpace;
  }
  const sepAfter = nextSepIndex(text, targetStart);
  if (sepAfter !== -1 && sepAfter + 1 < anchorStart && sepAfter - targetStart <= 24) {
    return sepAfter + 1;
  }
  const ownSep = lastSepIndex(text, targetStart);
  if (ownSep >= ownSpace && targetStart - (ownSep + 1) <= 16) {
    return ownSep + 1;
  }
  if (nextSpace !== -1 && nextSpace + 1 <= anchorStart) return nextSpace + 1;
  return targetStart;
}

/**
 * Strips outer table pipes and trims the start of a content snippet only when the primary match
 * would otherwise fall past the row's 2-line visible budget, keeping as much leading context as fits.
 */
export function windowSnippet(
  rawText: string,
  rawHighlights: SearchHighlight[],
  terms: readonly string[],
  budget = 140,
): { text: string; highlights: SearchHighlight[] } {
  const cleaned = stripOuterTablePipes(rawText, rawHighlights);
  const { text, highlights } = cleaned;
  if (highlights.length === 0) return cleaned;
  const anchor = highlights[primarySpanIndex(text, highlights, terms)] ?? highlights[0];
  if (!anchor || anchor[1] <= budget) return cleaned;
  const matchLen = anchor[1] - anchor[0];
  const wantLead = Math.max(14, budget - matchLen - 16);
  const targetStart = Math.max(0, anchor[0] - wantLead);
  if (targetStart === 0) return cleaned;
  const start = snippetStart(text, anchor[0], targetStart);
  if (start === 0) return cleaned;
  const prefix = "… ";
  const offset = prefix.length - start;
  const shifted: SearchHighlight[] = [];
  for (const [s, e] of highlights) {
    if (e <= start) continue;
    shifted.push([Math.max(prefix.length, s + offset), e + offset]);
  }
  return { text: `${prefix}${text.slice(start)}`, highlights: shifted };
}
