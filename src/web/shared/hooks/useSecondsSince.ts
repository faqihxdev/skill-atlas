import { useEffect, useState } from "react";

/** Seconds since `start` in tenths of a second; 0 when `start` is null. */
export function useSecondsSince(start: number | null): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (start === null) return;
    const timer = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [start]);

  return start === null ? 0 : Math.max(0, Math.floor((now - start) / 100)) / 10;
}
