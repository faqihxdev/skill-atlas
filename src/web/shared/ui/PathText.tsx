import { Fragment, type ReactNode } from "react";

/** Lets a Windows or POSIX path wrap after its separators, so a segment stays whole while it fits. */
export function breakAfterSlashes(path: string): ReactNode[] {
  let end = 0;
  return path.split(/(?<=[\\/])/).map((part) => {
    end += part.length;
    return (
      <Fragment key={end}>
        {part}
        {end < path.length ? <wbr /> : null}
      </Fragment>
    );
  });
}

/** A path in the code face that falls back to a mid-word wrap only when a segment is too wide. */
export function PathText({
  path,
  className = "text-[0.9em]",
}: {
  path: string;
  className?: string;
}) {
  return (
    <code className={`font-mono [overflow-wrap:anywhere] ${className}`}>
      {breakAfterSlashes(path)}
    </code>
  );
}

/**
 * A path on one line, cut in the middle when it does not fit, so its last segment stays in view.
 * The front gives way first, by whole characters (and half a pixel for rounding) so no gap opens
 * at the cut. It keeps two of them; past that the last segment is cut too.
 */
export function PathLine({ path }: { path: string }) {
  const end = path.length - 2;
  const cut = Math.max(path.lastIndexOf("/", end), path.lastIndexOf("\\", end), 0);
  const front = path.slice(0, cut);
  const last = path.slice(cut);
  const part = "overflow-hidden text-ellipsis whitespace-pre";
  return (
    <span className="@container flex min-w-0 flex-1 font-mono">
      {front ? (
        <span
          className={`shrink-0 ${part}`}
          style={{
            minWidth: `${Math.min(2, front.length)}ch`,
            maxWidth: `calc(round(down, 100cqw - ${last.length}ch, 1ch) + 0.5px)`,
          }}
        >
          {front}
        </span>
      ) : null}
      <span className={`min-w-0 ${part}`}>{last}</span>
    </span>
  );
}
