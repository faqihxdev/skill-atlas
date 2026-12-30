import { useEffect, useEffectEvent } from "react";

/** Runs `callback` whenever the browser window loses focus. */
export function useWindowBlur(callback: () => void): void {
  const run = useEffectEvent(callback);
  useEffect(() => {
    const onBlur = () => run();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, []);
}
