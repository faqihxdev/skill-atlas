import type { ReactNode, Ref } from "react";
import { useHighlightedCode } from "../hooks/useHighlightedCode.ts";
import { CodeTokenBlock } from "./CodeTokens.tsx";
import { CopyIconButton } from "./CopyButton.tsx";
import { ScrollBox, type ScrollFadeBg } from "./ScrollBox.tsx";

/**
 * Reads a fenced block from what react-markdown passes for `<code>`, or null for inline code.
 * Fenced code ends in a line break unless it is empty. Inline code is never empty and never holds
 * a line break.
 */
export function fencedCode(
  className: string | undefined,
  children: ReactNode,
): { code: string; language: string | null } | null {
  const raw = String(children ?? "");
  if (raw !== "" && !raw.endsWith("\n")) return null;
  return {
    code: raw.replace(/\n$/, ""),
    language: /language-([\w+#.-]+)/.exec(className ?? "")?.[1] ?? null,
  };
}

const SHORT_CODE = 20;

/** Inline code. A short piece never breaks in a table, so its column needs no more than its width. */
export function CodeSpan({ text, children = text }: { text: string; children?: ReactNode }) {
  return <code data-short={text.length <= SHORT_CODE ? "true" : undefined}>{children}</code>;
}

/**
 * A fenced code block inside `.prose`, keeping every line whole so commands scroll cleanly sideways
 * with the edge fade. Its language and copy button have a row of their own above the code. Where a
 * mouse can hover, a block with no language does without that row, and its copy button floats over
 * the end of line 1.
 */
export function CodeBlock({
  code,
  language,
  fadeBg,
  mark,
  viewportRef,
}: {
  code: string;
  language?: string | null;
  fadeBg: ScrollFadeBg;
  /** Set on the block that holds the opened line: marks its whole box, or only the words found. */
  mark?: "true" | "words" | null;
  viewportRef?: Ref<HTMLDivElement>;
}) {
  const highlighted = useHighlightedCode(code, language);

  return (
    <div className="code-block">
      {language || code !== "" ? (
        <div data-highlight-ignore data-bare={language ? undefined : "true"} className="code-head">
          <span className={`min-w-0 truncate ${language ? "" : "hidden touch:block"}`}>
            {language || "Code"}
          </span>
          {code !== "" ? (
            <div className="code-copy">
              <CopyIconButton label="Copy code" getText={() => code} />
            </div>
          ) : null}
        </div>
      ) : null}
      <ScrollBox
        axis="x"
        fadeBg={fadeBg}
        className="overflow-hidden"
        {...(viewportRef ? { viewportRef } : {})}
        {...(mark ? { viewportTabIndex: -1 } : {})}
        viewportRender={
          <pre data-line-mark={mark ?? undefined} aria-current={mark ? "location" : undefined} />
        }
      >
        <code className={highlighted ? "code-syntax" : undefined}>
          {highlighted ? <CodeTokenBlock lines={highlighted} /> : code}
        </code>
      </ScrollBox>
    </div>
  );
}
