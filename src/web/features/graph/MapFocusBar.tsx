import { ChevronLeft, ChevronRight, Focus } from "lucide-react";
import { useState } from "react";
import { usePresence } from "../../shared/hooks/usePresence.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi, type FocusStep, type MapFocus, type SavedMapFocus } from "../../shared/state/ui.ts";
import { NodeIcon, SeverityMark } from "../../shared/ui/Marks.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import { countBySeverity, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { executeChatAction } from "../../shared/utils/chatActions.ts";
import { cardSelector, focusSoon } from "../../shared/utils/focus.ts";
import { plural, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import { DUR_FAST } from "../../shared/utils/motion.ts";
import { focusOrder, nextFocusStep } from "./focusOrder.ts";
import { requestFocusClearFocus } from "./hoverGuard.ts";

function problemSummary(index: AtlasIndex): {
  severity: "error" | "warning";
  label: string;
} {
  const counts = countBySeverity(index.atlas.findings.filter((finding) => !finding.dismissed));
  const hasError = counts.error > 0;
  const hasWarning = counts.warning > 0;
  return {
    severity: hasError ? "error" : "warning",
    label: hasError && hasWarning ? "Errors & warnings" : hasError ? "Errors" : "Warnings",
  };
}

/** Names what clearing a Chat highlight goes back to. */
function wayBack(saved: SavedMapFocus): { to: string; hint: string } {
  return saved.kind === "lens"
    ? {
        to: PROVIDER_LABEL[saved.provider],
        hint: `Clears this highlight and shows the map as ${PROVIDER_LABEL[saved.provider]} again`,
      }
    : { to: "Problems", hint: "Clears this highlight and shows errors and warnings again" };
}

function focusLabel(index: AtlasIndex, focus: MapFocus): string {
  switch (focus.kind) {
    case "chat":
      return focus.label;
    case "problems":
      return problemSummary(index).label;
    case "lens":
      return `As ${PROVIDER_LABEL[focus.provider]}`;
  }
}

function focusKey(focus: MapFocus): string {
  switch (focus.kind) {
    case "chat":
      return `chat:${focus.label}`;
    case "problems":
      return "problems";
    case "lens":
      return `lens:${focus.provider}`;
  }
}

/** Says each new focus and step once, for the bar over the map and the one in the mobile sheet. */
export function FocusAnnouncer({ index }: { index: AtlasIndex }) {
  const mapFocus = useUi((state) => state.mapFocus);
  const stepId = useUi((state) => state.focusStep?.id ?? null);
  let text = "";
  if (mapFocus !== null) {
    const ids = focusOrder(index, mapFocus);
    const at = stepId === null ? -1 : ids.indexOf(stepId);
    const label = focusLabel(index, mapFocus);
    text =
      ids.length === 0
        ? `Nothing matches ${label}.`
        : at >= 0
          ? `${at + 1} of ${ids.length}: ${index.nodes.get(stepId ?? "")?.name ?? ""}`
          : `${label}, ${plural(ids.length, "card")}`;
  }
  return (
    <span className="sr-only" role="status">
      {text}
    </span>
  );
}

/**
 * Single unified map focus bar for Chat highlights, Problems, and Provider lens.
 * On desktop it sits as a fixed 40 px single-row pill beside the map toolbar with `usePresence`;
 * on mobile it renders inline inside `<Fold>` at the top of the bottom sheet.
 *
 * The stepped name comes last because its width changes, so every button stays under the pointer
 * at every step. Where the bar is narrow that name takes the place of the label.
 */
export function MapFocusBar({ index, inline = false }: { index: AtlasIndex; inline?: boolean }) {
  const mapFocus = useUi((state) => state.mapFocus);
  const savedFocusBeforeChat = useUi((state) => state.savedFocusBeforeChat);
  const focusStep = useUi((state) => state.focusStep);
  const highlightCovered = useUi((state) => state.highlightCovered);
  const clearMapFocus = useUi((state) => state.clearMapFocus);
  const stepFocusNode = useUi((state) => state.stepFocusNode);

  // Keep the last active mode mounted during the short exit transition so the bar never snaps to empty.
  const [lastFocus, setLastFocus] = useState<MapFocus | null>(mapFocus);
  if (mapFocus !== null && mapFocus !== lastFocus) setLastFocus(mapFocus);
  const [lastStep, setLastStep] = useState<FocusStep | null>(focusStep);
  if (mapFocus !== null && focusStep !== lastStep) setLastStep(focusStep);
  const [lastSaved, setLastSaved] = useState<SavedMapFocus | null>(savedFocusBeforeChat);
  if (mapFocus !== null && savedFocusBeforeChat !== lastSaved) setLastSaved(savedFocusBeforeChat);
  const [lastCovered, setLastCovered] = useState(highlightCovered);
  if (mapFocus !== null && highlightCovered !== lastCovered) setLastCovered(highlightCovered);

  const presence = usePresence(!inline && mapFocus !== null, DUR_FAST);

  const activeFocus = mapFocus ?? lastFocus;
  const activeStep = mapFocus !== null ? focusStep : lastStep;
  const activeSaved = mapFocus !== null ? savedFocusBeforeChat : lastSaved;
  const activeCovered = mapFocus !== null ? highlightCovered : lastCovered;

  if (!inline && !presence.mounted) return null;
  if (!activeFocus) return null;

  const closing = !inline && presence.phase === "closing";
  const ids = focusOrder(index, activeFocus);
  const count = ids.length;
  const canStep = activeFocus.kind !== "lens" && count > 1;
  const stepIndex = canStep && activeStep !== null ? ids.indexOf(activeStep.id) : -1;
  const steppedNode =
    stepIndex >= 0 && activeStep !== null ? index.nodes.get(activeStep.id) : undefined;
  const label = focusLabel(index, activeFocus);
  const back = activeFocus.kind === "chat" && activeSaved !== null ? wayBack(activeSaved) : null;

  const stepBy = (delta: -1 | 1) => {
    const id = nextFocusStep(index, activeFocus, activeStep?.id ?? null, delta);
    if (id !== null) stepFocusNode(id);
  };

  const onClear = () => {
    if (ids.length > 0) requestFocusClearFocus(ids);
    clearMapFocus({ restorePrior: true });
  };

  /** Puts Chat away and brings its highlight into view, as the action's chip in Chat does. */
  const onShowHighlight = () => {
    if (activeFocus.kind !== "chat") return;
    const { nodeIds, label } = activeFocus;
    executeChatAction({ type: "highlight_nodes", nodeIds, label }, index, {
      source: "user",
      keepStep: true,
      dismissChat: () => useChatStore.getState().dismiss(),
    });
  };

  const onShowEverything = () => {
    clearMapFocus({ restorePrior: false });
    const id = useUi.getState().selectedId;
    const fallback = '[data-card-main][tabindex="0"], [data-group-toggle][tabindex="0"]';
    focusSoon(id && document.querySelector(cardSelector(id)) ? cardSelector(id) : fallback);
  };

  const leadingMark =
    activeFocus.kind === "chat" ? (
      <Focus size={14} className="shrink-0 text-ink-secondary" aria-hidden />
    ) : activeFocus.kind === "problems" ? (
      <SeverityMark severity={problemSummary(index).severity} />
    ) : (
      <ProviderLogo provider={activeFocus.provider} size={14} className="shrink-0" />
    );

  const outerClass = inline
    ? "@container/focus flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.8125rem] text-ink-secondary"
    : `focus-bar-anim ${
        closing ? "pointer-events-none" : "pointer-events-auto"
      } flex h-[40px] w-fit max-w-full flex-nowrap items-center gap-[6px] rounded-lg border border-hairline bg-surface/90 p-[3px] pl-[10px] text-[13px] leading-none text-ink-secondary backdrop-blur touch:h-[52px]`;

  const actionBtnClass = inline
    ? "inline-flex min-h-[2rem] shrink-0 items-center justify-center rounded-md border border-control-edge px-2.5 py-0.5 text-[0.78125rem] font-medium text-ink hover:border-ink-primary hover:bg-surface hover:text-ink-primary touch:min-h-[44px]"
    : "inline-flex h-[32px] shrink-0 items-center justify-center rounded-md px-[10px] text-[13px] font-medium text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:h-[44px]";
  const clearBtnClass = `${actionBtnClass} ${inline && !canStep ? "ml-auto" : ""}`;

  const stepBtnClass = `inline-flex ${
    inline ? "size-7" : "size-[32px]"
  } shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:size-[44px]`;

  const nameClass = `flex min-w-0 items-center gap-[6px] ${inline ? "flex-[1_1_3rem]" : "pr-[7px]"}`;
  const rule = inline ? null : (
    <span className="mx-[2px] h-[20px] w-px shrink-0 bg-edge" aria-hidden />
  );

  const bar = (
    <div
      data-map-focus-bar
      data-focus-kind={activeFocus.kind}
      data-phase={inline ? undefined : presence.phase}
      data-closing={closing ? "true" : undefined}
      inert={closing || undefined}
      className={outerClass}
    >
      {count === 0 ? (
        <>
          <span
            key={`${focusKey(activeFocus)}:empty`}
            className="content-fade flex min-w-0 items-center gap-[6px]"
          >
            {leadingMark}
            <span className="cap-box min-w-0 truncate">Nothing matches {label}.</span>
          </span>
          <button type="button" className={`pressable ${clearBtnClass}`} onClick={onShowEverything}>
            Show everything
          </button>
        </>
      ) : (
        <>
          <span
            key={focusKey(activeFocus)}
            className="content-fade flex shrink-0 items-center gap-[6px]"
          >
            {leadingMark}
            <span
              className={`items-center gap-[6px] ${canStep ? "hidden @min-[460px]/focus:flex" : "flex"}`}
            >
              <strong
                className={`cap-box truncate font-medium text-ink-primary ${
                  inline ? "max-w-[22ch]" : "max-w-[16ch] @min-[560px]/focus:max-w-[20ch]"
                }`}
                title={label}
              >
                {label}
              </strong>
              {canStep ? null : (
                <span className="cap-box shrink-0 text-ink-muted tabular-nums">({count})</span>
              )}
            </span>
          </span>

          {canStep ? (
            <span className="flex shrink-0 items-center gap-[2px]">
              <Tip label="Previous highlighted card" keys="[" side="bottom">
                <button
                  type="button"
                  aria-label="Previous highlighted card"
                  aria-keyshortcuts="["
                  className={`pressable ${stepBtnClass}`}
                  onClick={() => stepBy(-1)}
                >
                  <ChevronLeft size={14} aria-hidden />
                </button>
              </Tip>
              <span
                aria-hidden
                className={`cap-box text-center font-medium whitespace-nowrap tabular-nums ${
                  stepIndex >= 0 ? "text-ink-primary" : "text-ink-muted"
                }`}
                style={{ width: `${2 * String(count).length + 3}ch` }}
              >
                {stepIndex >= 0 ? stepIndex + 1 : "–"} / {count}
              </span>
              <span
                aria-hidden
                className={
                  inline
                    ? "cap-box shrink-0 text-ink-muted"
                    : "cap-box hidden shrink-0 text-ink-muted @min-[340px]/focus:inline"
                }
              >
                {count === 1 ? "card" : "cards"}
              </span>
              <Tip label="Next highlighted card" keys="]" side="bottom">
                <button
                  type="button"
                  aria-label="Next highlighted card"
                  aria-keyshortcuts="]"
                  className={`pressable ${stepBtnClass}`}
                  onClick={() => stepBy(1)}
                >
                  <ChevronRight size={14} aria-hidden />
                </button>
              </Tip>
            </span>
          ) : null}

          {rule}
          <Tip label={back?.hint ?? "Clear map focus"} side="bottom">
            <button
              type="button"
              aria-label={back ? `Back to ${back.to}` : undefined}
              className={`pressable ${clearBtnClass}`}
              onClick={onClear}
            >
              {back ? "Back" : "Clear"}
              {back ? (
                <span className="hidden whitespace-pre @min-[560px]/focus:inline">
                  {` to ${back.to}`}
                </span>
              ) : null}
            </button>
          </Tip>
          {activeFocus.kind === "chat" && activeCovered ? (
            <Tip label="Puts Chat away and shows these cards" side="bottom">
              <button
                type="button"
                aria-label="Show the highlighted cards"
                className={`pressable content-fade ${actionBtnClass}`}
                onClick={onShowHighlight}
              >
                Show
              </button>
            </Tip>
          ) : null}

          {steppedNode ? (
            <span className={nameClass}>
              {rule}
              <NodeIcon node={steppedNode} size={13} className="shrink-0" />
              <span
                className="cap-box min-w-0 max-w-[24ch] truncate font-medium text-ink-primary"
                title={steppedNode.name}
              >
                {steppedNode.name}
              </span>
            </span>
          ) : canStep ? (
            <span className={`${nameClass} @min-[460px]/focus:hidden`}>
              {rule}
              <span className="cap-box min-w-0 truncate font-medium text-ink-primary" title={label}>
                {label}
              </span>
            </span>
          ) : null}
        </>
      )}
    </div>
  );

  // The room it asks for never depends on the step, so a longer name cannot wrap it to another row.
  return inline ? (
    bar
  ) : (
    <div data-map-notice className="@container/focus min-w-0 flex-[1_1_340px]">
      {bar}
    </div>
  );
}
