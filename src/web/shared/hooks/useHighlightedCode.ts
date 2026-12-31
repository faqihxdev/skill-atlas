import { useQuery } from "@tanstack/react-query";
import { reportError } from "../api/report.ts";
import {
  highlightLines,
  loadLanguage,
  MAX_HIGHLIGHT_CHARS,
  normalizeLanguage,
  readyHighlighter,
  type HighlightLine,
} from "../utils/codeHighlight.ts";

async function fetchHighlighter(language: string) {
  try {
    return await loadLanguage(language);
  } catch (error) {
    reportError("load-code-language", error);
    return null;
  }
}

/**
 * Lazily loads the highlight.js grammar for `language` through TanStack Query and returns per-line
 * token trees, or null while loading, when the language is unknown, or when the snippet is too big.
 */
export function useHighlightedCode(
  code: string,
  language: string | null | undefined,
): HighlightLine[] | null {
  const canonical = normalizeLanguage(language);
  const needsHighlight = canonical !== null && code !== "" && code.length <= MAX_HIGHLIGHT_CHARS;
  const cached = needsHighlight ? readyHighlighter(canonical) : null;
  const query = useQuery({
    queryKey: ["code-lang", canonical],
    queryFn: () => (canonical ? fetchHighlighter(canonical) : Promise.resolve(null)),
    enabled: needsHighlight && cached === null,
    staleTime: "static",
    retry: false,
    networkMode: "always",
  });
  if (!needsHighlight) return null;
  const hljs = cached ?? query.data ?? null;
  if (!hljs) return null;
  return highlightLines(hljs, code, canonical);
}
