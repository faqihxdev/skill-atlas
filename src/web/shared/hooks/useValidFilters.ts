import { useEffect } from "react";
import { useUi } from "../state/ui.ts";
import {
  countBySeverity,
  countProblems,
  matchesHighlight,
  type AtlasIndex,
} from "../utils/atlasIndex.ts";
import { summaryFindings } from "../utils/ledger.ts";

/** Turns off any active filter whose count dropped to zero, so the owner is never stuck in it. */
export function useValidFilters(index: AtlasIndex | null): void {
  const mapFocus = useUi((state) => state.mapFocus);
  const savedFocusBeforeChat = useUi((state) => state.savedFocusBeforeChat);
  const focusStep = useUi((state) => state.focusStep);
  const findingFilter = useUi((state) => state.findingFilter);

  useEffect(() => {
    if (!index) return;
    const {
      clearMapFocus,
      setChatFocus,
      clearFocusStep,
      clearSavedFocusBeforeChat,
      setFindingFilter,
    } = useUi.getState();

    const hasProvider = (provider: string) =>
      index.atlas.nodes.some((node) => node.kind === "provider" && node.provider === provider);
    const problemCount = countProblems(index);

    if (findingFilter !== "all") {
      const counts = countBySeverity(
        summaryFindings(index.atlas).filter((finding) => !finding.dismissed),
      );
      const nonEmptyLevels = (["error", "warning", "info"] as const).filter(
        (level) => counts[level] > 0,
      ).length;
      if (counts[findingFilter] === 0 || nonEmptyLevels < 2) setFindingFilter("all");
    }

    if (savedFocusBeforeChat !== null) {
      if (
        (savedFocusBeforeChat.kind === "problems" && problemCount === 0) ||
        (savedFocusBeforeChat.kind === "lens" && !hasProvider(savedFocusBeforeChat.provider))
      ) {
        clearSavedFocusBeforeChat();
      }
    }

    if (mapFocus !== null) {
      if (mapFocus.kind === "problems" && problemCount === 0) {
        clearMapFocus({ restorePrior: false });
        return;
      }
      if (mapFocus.kind === "lens" && !hasProvider(mapFocus.provider)) {
        clearMapFocus({ restorePrior: false });
        return;
      }
      if (mapFocus.kind === "chat") {
        const kept = mapFocus.nodeIds.filter((id) => index.nodes.has(id));
        if (kept.length === 0) {
          clearMapFocus({ restorePrior: true });
          return;
        }
        if (kept.length !== mapFocus.nodeIds.length) {
          setChatFocus({ nodeIds: kept, label: mapFocus.label }, { keepStep: true });
        }
      }
    }

    if (focusStep !== null) {
      if (mapFocus === null || mapFocus.kind === "lens") {
        clearFocusStep();
      } else if (mapFocus.kind === "chat") {
        if (!mapFocus.nodeIds.includes(focusStep.id) || !index.nodes.has(focusStep.id)) {
          clearFocusStep();
        }
      } else {
        const node = index.nodes.get(focusStep.id);
        if (!node || !matchesHighlight(index, node, "problems")) {
          clearFocusStep();
        }
      }
    }
  }, [index, mapFocus, savedFocusBeforeChat, focusStep, findingFilter]);
}
