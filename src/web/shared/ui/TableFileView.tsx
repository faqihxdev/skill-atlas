import { useCallback, useRef, useState, type ReactNode } from "react";
import { useSearchHighlight } from "../hooks/useSearchHighlight.ts";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import { delimiterForPath, parseDelimited } from "../utils/delimited.ts";
import { scrollIntoReadingView } from "../utils/focus.ts";
import { plural } from "../utils/format.ts";
import { DUR_SLOW, motionMs } from "../utils/motion.ts";
import { Button } from "./Button.tsx";
import { ScrollBox } from "./ScrollBox.tsx";

const INITIAL_ROWS = 500;
const MAX_ROWS = 4000;
const EMPTY_TERMS: readonly string[] = [];

function scrollMarkedRow(
  element: HTMLTableRowElement | null,
  focus: boolean,
  replay: boolean,
): void {
  if (!element) return;
  const scroller = element.closest("aside");
  const callout = element
    .closest("[data-table-view]")
    ?.querySelector<HTMLElement>("[data-finding-callout]");
  if (scroller) scrollIntoReadingView(scroller, element, callout);
  else element.scrollIntoView({ block: "center" });
  if (focus) element.focus({ preventScroll: true });
  if (replay && motionMs(DUR_SLOW) > 0) {
    for (const cell of element.querySelectorAll<HTMLElement>(":scope > th, :scope > td")) {
      cell.style.animation = "none";
      void cell.offsetWidth;
      cell.style.animation = "";
    }
  }
}

/**
 * Renders CSV, TSV and TAB files in the reader's table frame with sticky column headers, quiet
 * row numbers, and full line-mark and in-file search highlight support.
 */
export function TableFileView({
  text,
  filePath,
  markLine,
  lineNonce = 0,
  focusTarget = true,
  searchTerms = EMPTY_TERMS,
  findingNote,
}: {
  text: string;
  filePath: string;
  markLine: number | null;
  lineNonce?: number;
  focusTarget?: boolean;
  searchTerms?: readonly string[];
  findingNote?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lastLocationRef = useRef<{ key: string; element: HTMLTableRowElement | null } | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const table = parseDelimited(text, delimiterForPath(filePath, text));
  const tableKey = `${filePath}:${text.length}`;
  const markRowIndex =
    markLine === null
      ? -1
      : table.rows.findIndex((row) => markLine >= row.startLine && markLine <= row.endLine);
  const markInHeader =
    markLine !== null &&
    table.header !== null &&
    markLine >= table.header.startLine &&
    markLine <= table.header.endLine;

  const baseLimit = expandedKey === tableKey ? MAX_ROWS : INITIAL_ROWS;
  const visibleCount = Math.min(
    table.rows.length,
    Math.max(baseLimit, markRowIndex >= 0 ? Math.min(MAX_ROWS, markRowIndex + 25) : baseLimit),
  );
  const visibleRows = table.rows.slice(0, visibleCount);
  const hasSearchTerms = searchTerms.length > 0;
  const markAttr = hasSearchTerms ? "words" : "true";

  useSearchHighlight(containerRef, searchTerms, `${markLine ?? ""}:${lineNonce}:${text}`);

  const locationKey = markLine === null ? "" : `${markLine}:${lineNonce}`;
  const attachRow = useCallback(
    (element: HTMLTableRowElement | null) => {
      if (!element || locationKey === "") return;
      if (lastLocationRef.current?.key === locationKey) return;
      if (lastLocationRef.current === null && matchingInspectorScroll(useUi.getState()) !== null) {
        lastLocationRef.current = { key: locationKey, element };
        return;
      }
      const sameElement = lastLocationRef.current?.element === element;
      scrollMarkedRow(element, focusTarget, sameElement);
      lastLocationRef.current = { key: locationKey, element };
    },
    [locationKey, focusTarget],
  );

  if (table.header === null) {
    return (
      <div data-table-view className="prose">
        {findingNote ? <div className="mb-3">{findingNote}</div> : null}
        <p className="text-[0.875rem] text-ink-muted">This {table.formatLabel} file is empty.</p>
      </div>
    );
  }

  const colIndices = Array.from({ length: table.columnCount }, (_, at) => at);

  return (
    <div ref={containerRef} data-table-view className="prose">
      {findingNote ? <div className="mb-3">{findingNote}</div> : null}
      <div
        data-highlight-ignore
        className="mb-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.78125rem] text-ink-muted"
      >
        <span className="font-mono font-medium text-ink-secondary">{table.formatLabel}</span>
        <span aria-hidden>·</span>
        <span>{plural(table.rows.length, "row")}</span>
        <span aria-hidden>·</span>
        <span>{plural(table.columnCount, "column")}</span>
      </div>

      <ScrollBox
        axis="x"
        fade="none"
        className="scroll-table"
        viewportClassName="table-wrap"
        viewportRender={<div role="region" aria-label={`${table.formatLabel} table`} />}
      >
        <table className="data-table">
          <thead>
            <tr
              ref={markInHeader ? attachRow : undefined}
              data-line-mark={markInHeader ? markAttr : undefined}
              aria-current={markInHeader ? "location" : undefined}
              tabIndex={markInHeader ? -1 : undefined}
              className="outline-none"
            >
              <th
                scope="col"
                aria-label="Row"
                data-highlight-ignore
                className="w-[1%] text-right font-mono text-[0.75rem] font-normal text-ink-muted select-none"
              >
                #
              </th>
              {colIndices.map((col) => (
                <th key={col} scope="col" className="whitespace-nowrap">
                  {table.header?.cells[col] ?? ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => {
              const marked =
                markLine !== null && markLine >= row.startLine && markLine <= row.endLine;
              return (
                <tr
                  // eslint-disable-next-line react/no-array-index-key -- table rows are positional source records
                  key={rowIndex}
                  ref={marked ? attachRow : undefined}
                  data-line-mark={marked ? markAttr : undefined}
                  aria-current={marked ? "location" : undefined}
                  tabIndex={marked ? -1 : undefined}
                  className="outline-none"
                >
                  <td
                    aria-hidden
                    data-highlight-ignore
                    className="w-[1%] text-right font-mono text-[0.75rem] text-ink-muted tabular-nums select-none"
                  >
                    {rowIndex + 1}
                  </td>
                  {colIndices.map((col) => {
                    const value = row.cells[col] ?? "";
                    return (
                      <td
                        key={col}
                        className={value.includes("\n") ? "whitespace-pre-line" : undefined}
                      >
                        {value}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </ScrollBox>

      {table.rows.length > visibleCount ? (
        <div
          data-highlight-ignore
          className="mt-3 flex flex-wrap items-center gap-3 text-[0.8125rem] text-ink-muted"
        >
          <span>
            Showing {visibleCount.toLocaleString("en")} of {table.rows.length.toLocaleString("en")}{" "}
            rows.
          </span>
          {visibleCount < MAX_ROWS ? (
            <Button variant="secondary" onClick={() => setExpandedKey(tableKey)}>
              Show up to {Math.min(table.rows.length, MAX_ROWS).toLocaleString("en")} rows
            </Button>
          ) : (
            <span>Switch to Source for the full file.</span>
          )}
        </div>
      ) : null}
    </div>
  );
}
