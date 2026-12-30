/** Text whose backtick spans are shown as inline code, as written in findings and registry notes. */
export function Rich({ text }: { text: string }) {
  const parts = text.split(/`([^`]+)`/g);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code
            // eslint-disable-next-line react/no-array-index-key -- the parts never reorder
            key={index}
            className="rounded bg-surface-elevated box-decoration-clone px-1 py-px font-mono text-[0.86em] [overflow-wrap:anywhere]"
          >
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}
