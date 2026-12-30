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
