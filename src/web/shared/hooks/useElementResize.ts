import { useEffect, useRef, type RefObject } from "react";

/** Runs `onResize` when an element's layout dimensions change after its initial measurement. */
export function useElementResize(
  ref: RefObject<HTMLElement | null>,
  onResize: () => void,
  active = true,
): void {
  const callback = useRef(onResize);
  useEffect(() => {
    callback.current = onResize;
  }, [onResize]);

  useEffect(() => {
    if (!active) return;
    const element = ref.current;
    if (!element) return;
    let prevW = Math.round(element.getBoundingClientRect().width);
    let prevH = Math.round(element.getBoundingClientRect().height);
    const observer = new ResizeObserver(() => {
      const rect = element.getBoundingClientRect();
      const nextW = Math.round(rect.width);
      const nextH = Math.round(rect.height);
      if (nextW === prevW && nextH === prevH) return;
      prevW = nextW;
      prevH = nextH;
      callback.current();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, active]);
}
