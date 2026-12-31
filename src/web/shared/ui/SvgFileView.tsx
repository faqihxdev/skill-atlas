import { useState, type ReactNode } from "react";
import { splitFilePath } from "../utils/files.ts";
import { CodeView } from "./CodeView.tsx";
import { Segmented } from "./Segmented.tsx";

type Backdrop = "auto" | "light" | "dark";

const BACKDROPS = [
  { value: "auto", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const;

const BACKDROP_CLASS: Record<Backdrop, string> = {
  auto: "svg-checker",
  light: "bg-[#ffffff]",
  dark: "bg-[#000000]",
};

function svgDimensions(text: string): string | null {
  const open = /<svg\b([^>]*)>/i.exec(text)?.[1];
  if (!open) return null;
  const viewBox = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(open)?.[1];
  if (viewBox) {
    const parts = viewBox
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (
      parts.length === 4 &&
      parts.every(Number.isFinite) &&
      (parts[2] ?? 0) > 0 &&
      (parts[3] ?? 0) > 0
    ) {
      return `${Math.round(parts[2]!)} × ${Math.round(parts[3]!)}`;
    }
  }
  const w = /(?<![\w-])width\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(open)?.[1];
  const h = /(?<![\w-])height\s*=\s*["']([\d.]+)(?:px)?["']/i.exec(open)?.[1];
  if (w && h && Number(w) > 0 && Number(h) > 0) {
    return `${Math.round(Number(w))} × ${Math.round(Number(h))}`;
  }
  return null;
}

/**
 * Safe non-scripted SVG preview rendered inside an `<img>` data URL (never inline DOM), so scripts
 * or event handlers in audited files can never execute, with an Auto/Light/Dark backdrop switch.
 */
export function SvgFileView({
  text,
  filePath,
  findingNote,
}: {
  text: string;
  filePath: string;
  findingNote?: ReactNode;
}) {
  const [backdrop, setBackdrop] = useState<Backdrop>("auto");
  const [failedText, setFailedText] = useState<string | null>(null);
  const looksLikeSvg = /<svg\b/i.test(text);
  const failed = !looksLikeSvg || failedText === text;

  if (failed) {
    return (
      <div data-svg-view="fallback">
        {findingNote ? <div className="mb-3">{findingNote}</div> : null}
        <p
          role="status"
          className="mb-3 rounded-lg border border-hairline bg-surface px-3 py-2 text-[0.8125rem] text-ink-secondary"
        >
          Could not preview SVG. Showing source.
        </p>
        <CodeView text={text} filePath={filePath} markLine={null} />
      </div>
    );
  }

  const dims = svgDimensions(text);
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  const name = splitFilePath(filePath).name;

  return (
    <div data-svg-view="preview">
      {findingNote ? <div className="mb-3">{findingNote}</div> : null}
      <div className="overflow-hidden rounded-lg border border-hairline bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-3 py-1.5">
          <div className="flex items-center gap-2 text-[0.78125rem] text-ink-muted">
            <span className="font-mono font-medium text-ink-secondary">SVG</span>
            {dims ? (
              <>
                <span aria-hidden>·</span>
                <span className="font-mono tabular-nums">{dims}</span>
              </>
            ) : null}
          </div>
          <Segmented
            label="Preview background"
            options={BACKDROPS}
            value={backdrop}
            onChange={setBackdrop}
          />
        </div>
        <div
          className={`flex min-h-44 items-center justify-center p-6 transition-colors duration-(--dur-fast) ease-out-soft ${BACKDROP_CLASS[backdrop]}`}
        >
          <img
            src={dataUrl}
            alt={name}
            onLoad={(event) => {
              if (
                event.currentTarget.naturalWidth === 0 ||
                event.currentTarget.naturalHeight === 0
              ) {
                setFailedText(text);
              }
            }}
            onError={() => setFailedText(text)}
            className="max-h-[60vh] max-w-full object-contain"
          />
        </div>
      </div>
    </div>
  );
}
