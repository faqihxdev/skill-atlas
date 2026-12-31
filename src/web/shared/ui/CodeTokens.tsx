import { Fragment, type ReactNode } from "react";
import type { HighlightLine, HighlightNode } from "../utils/codeHighlight.ts";

function renderNodes(nodes: readonly HighlightNode[]): ReactNode {
  return nodes.map((node, index) => {
    if (typeof node === "string") return node;
    return (
      // eslint-disable-next-line react/no-array-index-key -- highlight tokens are immutable slices in source order
      <span key={index} className={node.className}>
        {renderNodes(node.children)}
      </span>
    );
  });
}

/** Renders one highlighted line for `CodeView`, preserving empty line height cleanly. */
export function CodeTokenLine({ nodes }: { nodes: readonly HighlightNode[] }) {
  if (nodes.length === 0) return " ";
  return <>{renderNodes(nodes)}</>;
}

/** Renders a multi-line highlighted code block for `CodeBlock` with exact newline preservation. */
export function CodeTokenBlock({ lines }: { lines: readonly HighlightLine[] }) {
  return (
    <>
      {lines.map((line, index) => (
        // eslint-disable-next-line react/no-array-index-key -- lines are positional in source order
        <Fragment key={index}>
          {index > 0 ? "\n" : null}
          {renderNodes(line)}
        </Fragment>
      ))}
    </>
  );
}
