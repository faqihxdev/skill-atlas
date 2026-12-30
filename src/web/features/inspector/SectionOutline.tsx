import { Popover } from "@base-ui/react/popover";
import { List } from "lucide-react";
import { useRef, useState } from "react";
import type { MarkdownHeading } from "../../../shared/markdownHeadings.ts";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import { POPOVER_COLLISION_PADDING } from "../../shared/utils/desktop.ts";
import { headingInView, moveByArrowKeys } from "../../shared/utils/focus.ts";

const INDENT_REM = 0.75;

/**
 * Finds the section on screen, or -1 above the first. A heading inside a quote or list shows
 * outside the flow this reads, and then no row is marked rather than a wrong one.
 */
function sectionInView(headings: readonly MarkdownHeading[]): number {
  const reader = document.querySelector("[data-reader-root]");
  const source = reader?.querySelector("[data-code-view]");
  const codeLines = source?.querySelectorAll(":scope > [data-code-line]");
  const shown = codeLines
    ? headings.flatMap((heading) => codeLines[heading.line - 1] ?? [])
    : [...(reader?.querySelectorAll(".prose > :is(h3, h4, h5, h6)") ?? [])];
  return shown.length === headings.length ? headingInView(shown) : -1;
}

/** Lists a file's headings and jumps to the one picked. */
export function SectionOutline({
  headings,
  onJump,
}: {
  headings: readonly MarkdownHeading[];
  onJump: (line: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState(-1);
  const listRef = useRef<HTMLDivElement | null>(null);
  const currentRef = useRef<HTMLButtonElement | null>(null);
  // The trigger dips as it opens, and a popup anchored to it is placed again on every frame.
  const anchor = useRef<HTMLSpanElement>(null);
  // The heading jumped to takes focus, so the trigger must not take it back.
  const picked = useRef(false);
  const topLevel = Math.min(...headings.map((heading) => heading.level));

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          picked.current = false;
          setCurrent(sectionInView(headings));
        }
        setOpen(next);
      }}
    >
      <span ref={anchor} className="inline-flex shrink-0">
        <Tip label="Jump to section">
          <Popover.Trigger
            aria-label="Jump to section"
            className="pressable inline-flex size-[min(1.75rem,36px)] shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:size-[44px] aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary"
          >
            <List size={14} aria-hidden />
          </Popover.Trigger>
        </Tip>
      </span>
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          sideOffset={6}
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Popover.Popup
            aria-label="Sections"
            initialFocus={() => currentRef.current}
            finalFocus={() => !picked.current}
            className="overlay-popup flex max-h-[min(26rem,var(--available-height))] w-[min(20rem,var(--available-width))] origin-(--transform-origin) flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-popover outline-none"
          >
            <ScrollBox
              fadeBg="surface"
              className="min-h-0 flex-1"
              viewportClassName="p-1"
              viewportRef={listRef}
              viewportTabIndex={-1}
            >
              {headings.map((heading, index) => (
                <button
                  key={heading.line}
                  ref={index === current ? currentRef : undefined}
                  type="button"
                  aria-current={index === current ? "true" : undefined}
                  title={heading.text}
                  className={`pressable flex min-h-8 w-full items-center rounded-md py-1 pr-2.5 text-left text-[0.8125rem] leading-snug focus-visible:outline-2 touch:min-h-[44px] focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary ${
                    index === current
                      ? "bg-surface-elevated font-medium text-ink-primary shadow-[inset_0_0_0_1px_var(--color-control-edge)]"
                      : "text-ink hover:bg-surface-elevated hover:text-ink-primary focus-visible:bg-surface-elevated focus-visible:text-ink-primary"
                  }`}
                  style={{
                    paddingLeft: `${0.625 + INDENT_REM * Math.min(3, heading.level - topLevel)}rem`,
                  }}
                  onKeyDown={(event) => moveByArrowKeys(event, listRef.current)}
                  onClick={() => {
                    picked.current = true;
                    setOpen(false);
                    onJump(heading.line);
                  }}
                >
                  <span
                    className={`line-clamp-2 min-w-0 [overflow-wrap:anywhere] ${heading.level === topLevel ? "font-medium" : ""}`}
                  >
                    {heading.text}
                  </span>
                </button>
              ))}
            </ScrollBox>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
