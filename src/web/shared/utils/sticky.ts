/**
 * Ref callback for a sticky bar in the side panel. With large text or a short panel the bar
 * wraps onto several rows; pinned, it would leave little room to read, so it is marked
 * `data-loose` and scrolls away with the content instead.
 */
export function looseWhenTall(bar: HTMLElement | null): (() => void) | undefined {
  const scroller = bar?.closest("aside");
  if (!bar || !scroller) return undefined;
  const update = () =>
    bar.toggleAttribute("data-loose", bar.offsetHeight > scroller.clientHeight * 0.18);
  // The observer reports once before the first paint, when reading sizes forces no layout.
  const observer = new ResizeObserver(update);
  observer.observe(bar);
  observer.observe(scroller);
  return () => observer.disconnect();
}
