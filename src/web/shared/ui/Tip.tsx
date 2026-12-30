import { Tooltip } from "@base-ui/react/tooltip";
import type { ReactElement, ReactNode, RefObject } from "react";
import { POPOVER_COLLISION_PADDING } from "../utils/desktop.ts";

export function Tip({
  label,
  keys,
  side = "bottom",
  align,
  anchor,
  children,
}: {
  label: ReactNode;
  /** Keyboard shortcut shown beside the label. */
  keys?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  /** Optional alternate positioning anchor (for example, a whole row so a flipped tooltip clears its title). */
  anchor?: RefObject<Element | null>;
  children: ReactElement;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner
          side={side}
          {...(align ? { align } : {})}
          {...(anchor ? { anchor } : {})}
          sideOffset={anchor ? 4 : 8}
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Tooltip.Popup className="tip flex items-center gap-2 rounded-md border border-edge bg-surface-elevated px-2 py-1 text-[0.8125rem] text-ink shadow-popover">
            {label}
            {keys ? <Kbd>{keys}</Kbd> : null}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-edge bg-canvas px-1.5 py-[2px] font-mono text-[0.6875rem] leading-none text-ink-secondary">
      {children}
    </kbd>
  );
}
