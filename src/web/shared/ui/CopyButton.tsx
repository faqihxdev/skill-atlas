import { Check, Copy } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { copyText } from "../utils/clipboard.ts";
import { Button, IconButton } from "./Button.tsx";

const CONFIRM_MS = 1600;

export function useCopy(
  getText: () => string,
  runCopy?: (onCopied: () => void) => void,
): { copied: boolean; copy: () => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const confirm = () => {
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), CONFIRM_MS);
  };
  const copy = () => {
    if (runCopy) {
      runCopy(confirm);
      return;
    }
    void copyText(getText(), confirm);
  };
  return { copied, copy };
}

function CopyIcon({ copied, size, icon }: { copied: boolean; size: number; icon?: ReactNode }) {
  return copied ? (
    <Check key="done" size={size} className="pop" aria-hidden />
  ) : (
    (icon ?? <Copy key="idle" size={size} aria-hidden />)
  );
}

const SWAP =
  "col-start-1 row-start-1 inline-flex min-w-0 items-center justify-center gap-1.5 transition-[opacity,scale] duration-(--dur-base) ease-out-soft";

/**
 * Copies text and confirms in place: the label crossfades to `doneLabel` for a moment. Both labels
 * share one grid cell, so the button keeps the wider one's width and nothing around it moves.
 */
export function CopyButton({
  getText,
  children,
  doneLabel = "Copied",
  variant = "secondary",
  wrap = false,
  icon,
  className = "",
}: {
  getText: () => string;
  children: ReactNode;
  doneLabel?: string;
  variant?: "primary" | "secondary" | "ghost";
  wrap?: boolean;
  icon?: ReactNode;
  className?: string;
}) {
  const { copied, copy } = useCopy(getText);
  return (
    <Button variant={variant} wrap={wrap} className={className} onClick={copy}>
      <span className={`inline-grid min-w-0 ${wrap ? "w-full" : ""}`}>
        <span
          className={`${SWAP} ${wrap ? "justify-start whitespace-normal" : ""} ${copied ? "scale-95 opacity-0" : ""}`}
          aria-hidden={copied}
        >
          {icon ?? <Copy size={15} aria-hidden className="shrink-0" />}
          <span className={wrap ? "min-w-0 [overflow-wrap:anywhere]" : "cap-box"}>{children}</span>
        </span>
        <span
          className={`${SWAP} ${wrap ? "justify-start whitespace-normal" : ""} ${copied ? "" : "scale-95 opacity-0"}`}
          aria-hidden
        >
          <Check
            key={String(copied)}
            size={15}
            className={`shrink-0 ${copied ? "pop" : ""}`}
            aria-hidden
          />
          <span className={wrap ? "min-w-0" : "cap-box"}>{doneLabel}</span>
        </span>
      </span>
      <span className="sr-only" aria-live="polite">
        {copied ? doneLabel : ""}
      </span>
    </Button>
  );
}

export function CopyIconButton({
  getText,
  label,
  doneLabel = "Copied",
  icon,
  side,
  className = "",
  runCopy,
}: {
  getText: () => string;
  label: string;
  doneLabel?: string;
  icon?: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  className?: string;
  runCopy?: (onCopied: () => void) => void;
}) {
  const { copied, copy } = useCopy(getText, runCopy);
  return (
    <IconButton
      label={copied ? doneLabel : label}
      {...(side ? { side } : {})}
      size="sm"
      className={className}
      onClick={copy}
    >
      <CopyIcon copied={copied} size={14} icon={icon} />
    </IconButton>
  );
}
