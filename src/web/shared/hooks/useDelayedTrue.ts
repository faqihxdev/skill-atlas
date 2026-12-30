import { useEffect, useState } from "react";

/**
 * Turns true only after `active` stays true for `delayMs`, so brief local reads never flash
 * a loading placeholder.
 */
export function useDelayedTrue(active: boolean, delayMs: number): boolean {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!active) return;
    const timer = window.setTimeout(() => setReady(true), delayMs);
    return () => {
      window.clearTimeout(timer);
      setReady(false);
    };
  }, [active, delayMs]);

  return active && ready;
}
