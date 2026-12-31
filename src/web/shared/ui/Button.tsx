import type { ButtonHTMLAttributes, ComponentPropsWithRef, ReactNode, RefObject } from "react";
import { Tip } from "./Tip.tsx";

type Variant = "primary" | "secondary" | "ghost";

const BASE =
  "inline-flex shrink-0 items-center gap-1.5 rounded-md text-[0.84375rem] font-medium disabled:pointer-events-none disabled:opacity-45 aria-disabled:cursor-default aria-disabled:opacity-45";

const VARIANTS: Record<Variant, string> = {
  primary: "bg-ink-primary text-canvas hover:opacity-88",
  secondary:
    "border border-control-edge text-ink hover:border-ink-primary hover:text-ink-primary hover:bg-surface",
  ghost: "text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary",
};

export function Button({
  variant = "secondary",
  wrap = false,
  className = "",
  children,
  ...rest
}: ComponentPropsWithRef<"button"> & {
  variant?: Variant;
  /** Allows multi-line button labels on narrow or enlarged-text panels. */
  wrap?: boolean;
  children: ReactNode;
}) {
  const layout = wrap
    ? "h-auto min-h-[min(2rem,40px)] max-w-full justify-start py-1.5 text-left whitespace-normal touch:min-h-[44px]"
    : "min-h-[min(2rem,40px)] justify-center py-1 whitespace-nowrap touch:min-h-[44px]";
  const padX = /\bp[xlr]?-/.test(className) ? "" : "px-3";
  return (
    <button
      type="button"
      className={`pressable ${BASE} ${layout} ${padX} ${VARIANTS[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

/** A square button that shows only an icon. `label` names it for screen readers and the tooltip. */
export function IconButton({
  label,
  keys,
  side,
  align,
  tipAnchor,
  size = "md",
  active = false,
  className = "",
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  keys?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  tipAnchor?: RefObject<Element | null>;
  size?: "sm" | "md";
  active?: boolean;
  children: ReactNode;
}) {
  const box = size === "sm" ? "size-[min(1.75rem,36px)]" : "size-[min(2rem,40px)]";
  // On touch and narrow screens every icon button is a 44 px target, in px so large text cannot grow it.
  return (
    <Tip
      label={label}
      {...(keys ? { keys } : {})}
      {...(side ? { side } : {})}
      {...(align ? { align } : {})}
      {...(tipAnchor ? { anchor: tipAnchor } : {})}
    >
      <button
        type="button"
        aria-label={label}
        className={`pressable ${BASE} justify-center whitespace-nowrap ${box} touch:size-[44px] ${active ? "bg-surface-elevated text-ink-primary" : VARIANTS.ghost} ${className}`}
        {...rest}
      >
        {children}
      </button>
    </Tip>
  );
}
