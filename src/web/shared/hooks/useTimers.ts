import { useEffect, useRef } from "react";

/** Named window timers that replace prior schedules under the same key and clear on unmount. */
export function useTimers(): {
  schedule: (key: string, fn: () => void, ms: number) => void;
  clear: (key: string) => void;
} {
  const timers = useRef(new Map<string, number>());

  useEffect(() => {
    const map = timers.current;
    return () => {
      for (const id of map.values()) window.clearTimeout(id);
      map.clear();
    };
  }, []);

  const clear = (key: string) => {
    const id = timers.current.get(key);
    if (id !== undefined) {
      window.clearTimeout(id);
      timers.current.delete(key);
    }
  };

  const schedule = (key: string, fn: () => void, ms: number) => {
    clear(key);
    timers.current.set(
      key,
      window.setTimeout(() => {
        timers.current.delete(key);
        fn();
      }, ms),
    );
  };

  return { schedule, clear };
}
