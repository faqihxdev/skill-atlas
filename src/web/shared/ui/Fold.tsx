import { useState, type ReactNode } from "react";

/**
 * Content that folds open and shut by its own height. Closed content is inert, so it leaves the
 * Tab order, hit-testing and the accessibility tree. It mounts on first open and then stays, so
 * the fold animates both ways without rendering rows nobody opened.
 */
export function Fold({
  open,
  id,
  className = "",
  children,
}: {
  open: boolean;
  /** For the trigger's `aria-controls`. */
  id?: string;
  className?: string;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return (
    <div className="fold" data-open={open} id={id}>
      <div className={`fold-inner ${className}`} inert={!open}>
        {mounted ? children : null}
      </div>
    </div>
  );
}
