import { FileCode, Wrench, type LucideIcon, type LucideProps } from "lucide-react";
import { createElement, type ReactNode } from "react";
import type { AtlasFile, AtlasNode, NodeKind, Severity } from "../../../shared/atlas.ts";
import {
  FileText,
  Hand,
  ListChecks,
  NotebookText,
  Plug,
  ScrollText,
  Sparkles,
  Table2,
} from "./mapIcons.tsx";
import { ProviderLogo } from "./ProviderLogos.tsx";

/** What a node is coloured as: its kind, except that notes stand apart from instruction files. */
export type KindHue = NodeKind | "note";

export function hueOf(node: AtlasNode): KindHue {
  return node.kind === "doc" && node.role === "note" ? "note" : node.kind;
}

/** One map from hue to its theme token, used on the map, panel, search and map key. */
export const KIND_COLOR: Record<KindHue, { cssVar: string; text: string; bg: string }> = {
  provider: {
    cssVar: "var(--color-kind-provider)",
    text: "text-kind-provider",
    bg: "bg-kind-provider",
  },
  doc: {
    cssVar: "var(--color-kind-doc)",
    text: "text-kind-doc",
    bg: "bg-kind-doc",
  },
  note: {
    cssVar: "var(--color-kind-note)",
    text: "text-kind-note",
    bg: "bg-kind-note",
  },
  skill: {
    cssVar: "var(--color-kind-skill)",
    text: "text-kind-skill",
    bg: "bg-kind-skill",
  },
  mcp: {
    cssVar: "var(--color-kind-mcp)",
    text: "text-kind-mcp",
    bg: "bg-kind-mcp",
  },
  tool: {
    cssVar: "var(--color-kind-tool)",
    text: "text-kind-tool",
    bg: "bg-kind-tool",
  },
};

export const PROVIDER_ON_FILL_TEXT = "text-kind-provider-on-fill";

const SEVERITY_COLOR: Record<Severity, string> = {
  error: "bg-signal-error",
  warning: "bg-signal-warning",
  info: "bg-mark",
};

const SEVERITY_OUTLINE: Record<Severity, string> = {
  error: "border-signal-error",
  warning: "border-signal-warning",
  info: "border-mark",
};

export const SEVERITY_LABEL: Record<Severity, string> = {
  error: "Error",
  warning: "Warning",
  info: "Note",
};

/**
 * Holds an icon beside the first line of text in a flex row, centred on its capitals whatever the
 * font's ascent and descent. `line` is the text's size and line height: the icon sits in a cap-high
 * box on this line's baseline, which `self-baseline` lines up with the text's. The icon must be a
 * block box, as an inline or flex one would move that baseline.
 */
export function CapLine({ line, children }: { line: string; children: ReactNode }) {
  return (
    <span className={`block shrink-0 self-baseline ${line}`}>
      <span className="inline-block h-[1cap] align-baseline">
        <span className="relative top-1/2 block -translate-y-1/2">{children}</span>
      </span>
    </span>
  );
}

/**
 * Errors are squares, warnings are diamonds, notes are dots, so they read without colour too.
 * `onCap` centres the mark on the capitals of text at that size and line height, as `CapLine` does.
 * A hollow mark is a dismissed finding's.
 */
export function SeverityMark({
  severity,
  className = "",
  onCap,
  hollow = false,
  silent = false,
}: {
  severity: Severity;
  className?: string;
  onCap?: string;
  hollow?: boolean;
  /** Beside words that already name the severity. */
  silent?: boolean;
}) {
  const shape =
    severity === "error"
      ? "rounded-[2px]"
      : severity === "warning"
        ? "rotate-45 rounded-[1px]"
        : "rounded-full";
  const mark = (
    <>
      <span
        aria-hidden
        data-severity-dot
        className={`block size-2 ${shape} ${hollow ? `border-[1.5px] ${SEVERITY_OUTLINE[severity]}` : SEVERITY_COLOR[severity]}`}
      />
      {silent ? null : <span className="sr-only">{SEVERITY_LABEL[severity]}</span>}
    </>
  );
  return onCap ? (
    <CapLine line={onCap}>{mark}</CapLine>
  ) : (
    <span className={`inline-flex shrink-0 ${className}`}>{mark}</span>
  );
}

function docIcon(node: Extract<AtlasNode, { kind: "doc" }>): LucideIcon {
  switch (node.role) {
    case "instructions":
    case "provider-rules":
      return ScrollText;
    case "registry":
      return Table2;
    case "sync-list":
      return ListChecks;
    case "note":
      return NotebookText;
  }
}

function nonProviderIcon(node: Exclude<AtlasNode, { kind: "provider" }>): LucideIcon {
  switch (node.kind) {
    case "skill":
      return node.userInvoked ? Hand : Sparkles;
    case "mcp":
      return Plug;
    case "tool":
      return Wrench;
    case "doc":
      return docIcon(node);
  }
}

export function NodeIcon({
  node,
  onFill = false,
  className = "",
  ...props
}: LucideProps & {
  node: AtlasNode;
  /** Drawn on a filled ink pill, where monochrome logos take the pill's text colour. */
  onFill?: boolean;
}) {
  if (node.kind === "provider") {
    const size = typeof props.size === "number" ? props.size : 14;
    const surfaceColor = onFill ? "text-canvas" : "text-ink-primary";
    return (
      <ProviderLogo
        provider={node.provider}
        size={size}
        className={`${surfaceColor} ${className}`.trim()}
      />
    );
  }
  return createElement(nonProviderIcon(node), {
    "aria-hidden": true,
    className: `${KIND_COLOR[hueOf(node)].text} ${className}`.trim(),
    ...props,
  });
}

export function FileIcon({ file, ...props }: LucideProps & { file: AtlasFile }) {
  const icon =
    file.kind === "script" || file.kind === "agent" || file.kind === "data" ? FileCode : FileText;
  return createElement(icon, { "aria-hidden": true, ...props });
}
