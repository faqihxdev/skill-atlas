import { useEffect, useState } from "react";
import { motionMs } from "../utils/motion.ts";

export interface Presence {
  mounted: boolean;
  /** "enter" on first paint (flips to "open" next rAF), "open" steady, "closing" during exit. */
  phase: "enter" | "open" | "closing";
}

interface PresenceState {
  open: boolean;
  mounted: boolean;
  phase: Presence["phase"];
}

/**
 * Keeps an overlay mounted for its exit transition and gives CSS one painted frame at
 * `[data-phase="enter"]` before flipping to `"open"`. Under reduced motion (`motionMs(exitMs) === 0`),
 * unmounts synchronously in the same render.
 */
export function usePresence(open: boolean, exitMs: number): Presence {
  const effectiveExit = motionMs(exitMs);
  const [state, setState] = useState<PresenceState>(() => ({
    open,
    mounted: open,
    phase: open ? (effectiveExit === 0 ? "open" : "enter") : "closing",
  }));

  let current = state;
  if (state.open !== open) {
    if (open) {
      current = {
        open: true,
        mounted: true,
        phase: effectiveExit === 0 ? "open" : state.mounted ? "open" : "enter",
      };
    } else if (effectiveExit === 0 || !state.mounted) {
      current = { open: false, mounted: false, phase: "closing" };
    } else {
      current = { open: false, mounted: true, phase: "closing" };
    }
    setState(current);
  } else if (!open && effectiveExit === 0 && state.mounted) {
    current = { open: false, mounted: false, phase: "closing" };
    setState(current);
  }

  useEffect(() => {
    if (current.open && current.phase === "enter") {
      const frame = requestAnimationFrame(() => {
        setState((prev) =>
          prev.open && prev.phase === "enter" ? { ...prev, phase: "open" } : prev,
        );
      });
      return () => cancelAnimationFrame(frame);
    }
    if (!current.open && current.mounted) {
      const timer = window.setTimeout(() => {
        setState((prev) => (!prev.open ? { open: false, mounted: false, phase: "closing" } : prev));
      }, motionMs(exitMs));
      return () => window.clearTimeout(timer);
    }
  }, [current.open, current.mounted, current.phase, exitMs]);

  return { mounted: current.mounted, phase: current.phase };
}
