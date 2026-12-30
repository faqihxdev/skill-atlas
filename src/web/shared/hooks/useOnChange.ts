import { useEffect, useEffectEvent, useRef } from "react";

/**
 * Runs `callback` after render whenever `value` changes, skipping the first render.
 * For telling a non-React widget, such as the graph viewport, about a request made elsewhere.
 */
export function useOnChange<T>(value: T, callback: (value: T) => void): void {
  const run = useEffectEvent(callback);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    run(value);
  }, [value]);
}
