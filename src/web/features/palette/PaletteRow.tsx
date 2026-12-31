import { CornerDownLeft, type LucideIcon } from "lucide-react";
import { createElement, memo, type ReactNode } from "react";
import type { AtlasNode, ProviderId, SearchHighlight, Severity } from "../../../shared/atlas.ts";
import { CapLine, NodeIcon, SeverityMark } from "../../shared/ui/Marks.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { Kbd } from "../../shared/ui/Tip.tsx";
import { plural } from "../../shared/utils/format.ts";
import { windowSnippet } from "./paletteSearch.ts";

export type Rank = 0 | 1 | 2 | 3 | 4 | 5;

/**
 * Where focus goes once the palette has closed: to where it was before, to what an item opened in
 * the details panel, to the place Back returned to there, or to the Chat composer.
 */
export type Landing = "origin" | "details" | "back" | "chat" | "preferences";

export interface Item {
  id: string;
  label: string;
  /** A second line, for findings. */
  detail?: string;
  /** Matched text line from inside a file, with `highlights` ranges marked. */
  snippet?: string;
  highlights?: SearchHighlight[];
  terms?: readonly string[];
  /** Additional matching lines in the same file beyond the shown line. */
  moreLines?: number;
  hint: string;
  /** Disambiguating folder for duplicate names in the same lane (display-only, not searched). */
  folder?: string;
  /** The app's own shortcut for the same action. */
  keys?: string;
  /** File and line, shown in monospace. */
  location?: string;
  /** The atlas node this row represents, drawn with its kind icon and colour. */
  node?: AtlasNode;
  /** Provider logo for single-provider actions such as switching the lens. */
  provider?: ProviderId;
  icon?: LucideIcon;
  /** A finding's severity, drawn as its shape in place of the icon. */
  severity?: Severity;
  /** Lower ranks list first among equal matches; the rank also names the result's group. */
  rank: Rank;
  landing: Landing;
  /** Returning false leaves closing the palette to the item. */
  run: () => void | boolean;
}

export function optionDomId(id: string): string {
  return `palette-${encodeURIComponent(id)}`;
}

function scrollSelectedIntoView(element: HTMLDivElement | null): void {
  element?.scrollIntoView({ block: "nearest" });
}

/** A result's name, which its marks centre on at any text size. */
const NAME_LINE = "text-[0.90625rem]";

function HighlightedSnippet({
  text,
  highlights,
  terms,
  budget,
}: {
  text: string;
  highlights: SearchHighlight[];
  terms: readonly string[];
  budget: number;
}) {
  const view = windowSnippet(text, highlights, terms, budget);
  if (view.highlights.length === 0) return view.text;
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of view.highlights) {
    if (start > cursor) parts.push(view.text.slice(cursor, start));
    parts.push(
      <mark
        key={start}
        className="rounded-[2px] bg-search-mark px-0.5 py-0 font-medium text-black underline decoration-black/75 decoration-[1.5px] underline-offset-[2px] [box-decoration-break:clone]"
      >
        {view.text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < view.text.length) parts.push(view.text.slice(cursor));
  return <>{parts}</>;
}

export const PaletteRow = memo(function PaletteRow({
  item,
  selected,
  scrollOnSelect,
  snippetBudget = 140,
  enterDelay,
  onRun,
  onHover,
}: {
  item: Item;
  selected: boolean;
  /** True only when keyboard navigation moved selection here; mouse hover never scrolls the list. */
  scrollOnSelect: boolean;
  /** Approximate 2-line character budget for content snippets at the current palette width. */
  snippetBudget?: number;
  /** Rises into place this many ms after mounting, for rows that arrive as a list. */
  enterDelay?: number;
  onRun: (item: Item) => void;
  onHover: (id: string) => void;
}) {
  // The edge marks the selection at once, so arrow keys feel exact; only the fill eases.
  return (
    <div
      id={optionDomId(item.id)}
      role="option"
      aria-selected={selected}
      tabIndex={-1}
      ref={scrollOnSelect ? scrollSelectedIntoView : undefined}
      className={`flex cursor-pointer items-baseline gap-3 rounded-lg px-3 py-2 transition-[background-color] duration-(--dur-fast) ease-out-soft motion-reduce:transition-none touch:min-h-[44px] ${selected ? "bg-surface-elevated shadow-[inset_0_0_0_1px_var(--color-control-edge)]" : ""} ${enterDelay === undefined ? "" : "fade-up"}`}
      style={enterDelay ? { animationDelay: `${enterDelay}ms` } : undefined}
      onPointerDown={(event) => {
        // Keep keyboard focus on the combobox input so clicking an expiring stale row never strands typing.
        event.preventDefault();
      }}
      onPointerMove={() => {
        if (!selected) onHover(item.id);
      }}
      onClick={() => onRun(item)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onRun(item);
      }}
    >
      {item.severity ? (
        <span className="flex w-[15px] shrink-0 justify-center">
          <SeverityMark severity={item.severity} onCap={NAME_LINE} />
        </span>
      ) : item.node || item.provider || item.icon ? (
        <CapLine line={NAME_LINE}>
          {item.node ? (
            <NodeIcon node={item.node} size={15} className="block" />
          ) : item.provider ? (
            <ProviderLogo provider={item.provider} size={15} className="block text-ink-primary" />
          ) : item.icon ? (
            createElement(item.icon, {
              size: 15,
              "aria-hidden": true,
              className: "block text-ink-muted",
            })
          ) : null}
        </CapLine>
      ) : null}
      {item.snippet !== undefined ? (
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 truncate text-[0.90625rem] font-medium text-ink-primary">
              {item.label}
            </span>
            {item.folder ? (
              <span className="min-w-0 truncate font-mono text-[0.75rem] text-ink-muted">
                {item.folder}
              </span>
            ) : null}
            {item.location ? (
              <span className="min-w-0 font-mono text-[0.75rem] [overflow-wrap:anywhere] text-ink-muted">
                {item.location}
              </span>
            ) : null}
            {item.moreLines && item.moreLines > 0 ? (
              <span className="ml-auto shrink-0 text-[0.75rem] text-ink-muted tabular-nums">
                +{plural(item.moreLines, "more line", "more lines")}
              </span>
            ) : null}
          </span>
          <span className="mt-1 line-clamp-2 text-[0.8125rem] leading-[1.45] break-words text-ink-secondary">
            <HighlightedSnippet
              text={item.snippet}
              highlights={item.highlights ?? []}
              terms={item.terms ?? []}
              budget={snippetBudget}
            />
          </span>
        </span>
      ) : (
        <>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-[0.90625rem] break-words text-ink-primary">
              {item.label}
            </span>
            {item.detail ? (
              <span className="mt-0.5 line-clamp-2 text-[0.8125rem] break-words text-ink-secondary">
                {item.detail}
              </span>
            ) : null}
            {item.hint || item.folder || item.location ? (
              <span className="mt-0.5 block text-[0.78125rem] [overflow-wrap:anywhere] text-ink-muted sm:hidden">
                {[item.hint, item.folder].filter(Boolean).join(" · ")}
                {item.location ? (
                  <span className={item.hint || item.folder ? "ml-2 font-mono" : "font-mono"}>
                    {item.location}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
          {item.hint || item.folder || item.location ? (
            <span className="hidden max-w-[40%] shrink-0 flex-col items-end text-right text-[0.78125rem] [overflow-wrap:anywhere] text-ink-muted sm:flex">
              {item.hint || item.folder ? (
                <span>{[item.hint, item.folder].filter(Boolean).join(" · ")}</span>
              ) : null}
              {item.location ? (
                <span
                  className={
                    item.hint || item.folder
                      ? "mt-0.5 font-mono text-[0.75rem]"
                      : "font-mono text-[0.75rem]"
                  }
                >
                  {item.location}
                </span>
              ) : null}
            </span>
          ) : null}
          {item.keys ? (
            <span className="shrink-0 touch:hidden">
              <Kbd>{item.keys}</Kbd>
            </span>
          ) : null}
        </>
      )}
      {/* Reserve the return-key column on every row so selection never shifts or re-wraps text. */}
      <CapLine line={NAME_LINE}>
        <CornerDownLeft
          size={13}
          aria-hidden
          className={`block text-ink-muted transition-opacity duration-(--dur-fast) ease-out-soft ${
            selected ? "opacity-100" : "invisible opacity-0"
          }`}
        />
      </CapLine>
    </div>
  );
});
