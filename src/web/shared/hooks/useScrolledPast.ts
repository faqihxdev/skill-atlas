import { useEffect, useState, type RefObject } from "react";

/** True once `target` has scrolled completely above the top of its `<aside>` scroller. */
export function useScrolledPast(targetRef: RefObject<HTMLElement | null>): boolean {
  const [past, setPast] = useState(false);

  useEffect(() => {
    const target = targetRef.current;
    const root = target?.closest("aside");
    if (!target || !root) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        // A responsive-hidden header (display: none) reports a 0x0 rect at the origin.
        if (entry.boundingClientRect.width === 0 && entry.boundingClientRect.height === 0) {
          setPast(false);
          return;
        }
        setPast(
          !entry.isIntersecting &&
            entry.boundingClientRect.bottom <= root.getBoundingClientRect().top + 1,
        );
      },
      { root, threshold: 0 },
    );
    observer.observe(target);

    return () => {
      observer.disconnect();
      setPast(false);
    };
  }, [targetRef]);

  return past;
}
