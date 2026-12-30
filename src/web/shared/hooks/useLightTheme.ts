import { useSyncExternalStore } from "react";
import { useUi } from "../state/ui.ts";

const lightQuery = window.matchMedia("(prefers-color-scheme: light)");

function subscribe(listener: () => void): () => void {
  lightQuery.addEventListener("change", listener);
  return () => lightQuery.removeEventListener("change", listener);
}

/** Whether the page shows its light colours, following the system while the theme does. */
export function useLightTheme(): boolean {
  const theme = useUi((state) => state.theme);
  const systemLight = useSyncExternalStore(subscribe, () => lightQuery.matches);
  return theme === "system" ? systemLight : theme === "light";
}
