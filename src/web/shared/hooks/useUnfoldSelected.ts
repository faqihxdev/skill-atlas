import { useEffect, useEffectEvent } from "react";
import { useUi } from "../state/ui.ts";

/**
 * Unfolds the map group that holds the selected node when the map first shows and whenever the
 * selection changes or asks to be revealed, so a skill picked from search, a finding, a link or
 * the address is never hidden. It runs inside the store update, before the map draws, so the map
 * can centre on the card. A rescan alone unfolds nothing the owner folded.
 */
export function useUnfoldSelected(groupOf: ReadonlyMap<string, string>): void {
  const unfold = useEffectEvent((id: string | null) => {
    const group = id === null ? undefined : groupOf.get(id);
    if (group !== undefined) useUi.getState().unfoldGroup(group);
  });
  const unfoldMany = useEffectEvent((ids: readonly string[]) => {
    for (const id of ids) unfold(id);
  });
  useEffect(() => {
    const initial = useUi.getState();
    unfold(initial.selectedId);
    if (initial.mapFocus?.kind === "chat") unfoldMany(initial.mapFocus.nodeIds);
    if (initial.focusStep !== null) unfold(initial.focusStep.id);
    return useUi.subscribe((state, previous) => {
      if (state.selectedId !== previous.selectedId || state.reveal !== previous.reveal) {
        unfold(state.selectedId);
      }
      if (state.mapFocus !== previous.mapFocus && state.mapFocus?.kind === "chat") {
        unfoldMany(state.mapFocus.nodeIds);
      }
      if (state.focusStep !== previous.focusStep && state.focusStep !== null) {
        unfold(state.focusStep.id);
      }
    });
  }, []);
}
