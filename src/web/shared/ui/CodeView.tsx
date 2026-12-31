import { Fragment, useCallback, useRef, type ReactNode } from "react";
import { useHighlightedCode } from "../hooks/useHighlightedCode.ts";
import { useSearchHighlight } from "../hooks/useSearchHighlight.ts";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import { languageForPath, normalizeLanguage } from "../utils/codeHighlight.ts";
import { scrollIntoReadingView } from "../utils/focus.ts";
import { DUR_SLOW, motionMs } from "../utils/motion.ts";
import { CodeTokenLine } from "./CodeTokens.tsx";

const MAX_LINES = 4000;
const EMPTY_TERMS: readonly string[] = [];

/** Lands on the line with context (and any inline finding callout) above it, optionally focusing it. */
function scrollMarkedLine(element: HTMLDivElement | null, focus: boolean, replay: boolean): void {
  if (!element) return;
  const scroller = element.closest("aside");
  const callout = element
    .closest("[data-code-view]")
    ?.querySelector<HTMLElement>("[data-finding-callout]");
  if (scroller) scrollIntoReadingView(scroller, element, callout);
  else element.scrollIntoView({ block: "center" });
  if (focus) element.focus({ preventScroll: true });
  if (replay && motionMs(DUR_SLOW) > 0) {
    element.style.animation = "none";
    void element.offsetWidth;
    element.style.animation = "";
  }
}

export function CodeView({
  text,
  filePath,
  language,
  markLine,
  lineNonce = 0,
  focusTarget = true,
  searchTerms = EMPTY_TERMS,
  findingNote,
}: {
  text: string;
  /** Optional file path used to infer the syntax grammar when `language` is omitted. */
  filePath?: string | undefined;
  /** Explicit language tag or alias, taking precedence over `filePath`. */
  language?: string | null | undefined;
  markLine: number | null;
  /** Bumped on each explicit jump so re-opening the same line scrolls and replays arrival cue. */
  lineNonce?: number;
  /** Whether scrolling to the marked line also moves keyboard focus into the reader. */
  focusTarget?: boolean;
  /** Query words from a content search hit, highlighted inside the hit line instead of the whole row. */
  searchTerms?: readonly string[];
  /** Inline callout describing the currently opened finding, placed above the marked line or top of file. */
  findingNote?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lastLocationRef = useRef<{ key: string; element: HTMLDivElement | null } | null>(null);
  const all = text.split("\n");
  if (all.at(-1) === "") all.pop();
  const lines = all.slice(0, MAX_LINES);
  const gutter = String(lines.length).length;
  const hasSearchTerms = searchTerms.length > 0;
  const hasLineInRange = markLine !== null && markLine >= 1 && markLine <= lines.length;
  const resolvedLang = normalizeLanguage(language) ?? languageForPath(filePath);
  const highlighted = useHighlightedCode(lines.join("\n"), resolvedLang);

  useSearchHighlight(containerRef, searchTerms, `${markLine ?? ""}:${lineNonce}:${text}`);

  const locationKey = markLine === null ? "" : `${markLine}:${lineNonce}`;
  const attachLine = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || locationKey === "") return;
      if (lastLocationRef.current?.key === locationKey) return;
      if (lastLocationRef.current === null && matchingInspectorScroll(useUi.getState()) !== null) {
        lastLocationRef.current = { key: locationKey, element };
        return;
      }
      const sameElement = lastLocationRef.current?.element === element;
      scrollMarkedLine(element, focusTarget, sameElement);
      lastLocationRef.current = { key: locationKey, element };
    },
    [locationKey, focusTarget],
  );

  return (
    <div
      ref={containerRef}
      data-code-view
      className={`font-mono text-[0.78125rem] leading-[1.55] ${highlighted ? "code-syntax" : ""}`}
    >
      {findingNote && !hasLineInRange ? (
        <div className="mb-3 px-2 font-sans">{findingNote}</div>
      ) : null}
      {lines.map((line, index) => {
        const number = index + 1;
        const marked = number === markLine;
        const tokenLine = highlighted?.[index];
        return (
          // eslint-disable-next-line react/no-array-index-key -- lines are positional and never reorder
          <Fragment key={index}>
            {marked && findingNote ? (
              <div className="my-2 px-1 font-sans">{findingNote}</div>
            ) : null}
            <div
              ref={marked ? attachLine : undefined}
              data-code-line
              data-line-mark={marked ? (hasSearchTerms ? "words" : "true") : undefined}
              tabIndex={marked ? -1 : undefined}
              aria-current={marked ? "location" : undefined}
              className="flex gap-3 rounded-sm px-2 outline-none data-[line-mark=true]:bg-surface-elevated data-[line-mark=true]:text-ink-primary data-[line-mark=true]:shadow-[inset_0_0_0_1px_var(--color-control-edge)]"
            >
              <span
                aria-hidden
                className="shrink-0 text-right text-ink-muted select-none"
                style={{ width: `${gutter}ch` }}
              >
                {number}
              </span>
              <span className="min-w-0 break-words whitespace-pre-wrap">
                {tokenLine ? <CodeTokenLine nodes={tokenLine} /> : line === "" ? " " : line}
              </span>
            </div>
          </Fragment>
        );
      })}
      {all.length > MAX_LINES ? (
        <p className="px-2 pt-3 font-sans text-[0.8125rem] text-ink-muted">
          Showing the first {MAX_LINES.toLocaleString("en")} of {all.length.toLocaleString("en")}{" "}
          lines.
        </p>
      ) : null}
    </div>
  );
}
