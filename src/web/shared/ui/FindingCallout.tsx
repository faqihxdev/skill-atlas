import { ChevronLeft, ChevronRight, EyeOff, RotateCcw } from "lucide-react";
import { hasFiles, type Atlas, type Finding } from "../../../shared/atlas.ts";
import { queryClient, setFindingDismissed } from "../api/queries.ts";
import { useUi, type FindingFilter, type MapFocus } from "../state/ui.ts";
import { buildIndex, countProblems, type AtlasIndex } from "../utils/atlasIndex.ts";
import { findingGroupKey } from "../utils/findingGroups.ts";
import {
  findingGroupSelector,
  findingSelector,
  focusAfterAtlas,
  UNDO_FALLBACKS,
  focusInspector,
} from "../utils/focus.ts";
import { laneStop, orderedSummaryFindings, summaryFindings } from "../utils/ledger.ts";
import { IconButton } from "./Button.tsx";
import { hueOf, SeverityMark } from "./Marks.tsx";
import { Rich } from "./Rich.tsx";

/** Remembers the index of the active finding so stepping after a dismissal keeps its place. */
let lastOpenAnchor: { findingId: string; index: number } | null = null;

function mapFocusSteppable(index: AtlasIndex, focus: MapFocus | null): boolean {
  if (focus === null || focus.kind === "lens") return false;
  if (focus.kind === "problems") return countProblems(index) >= 2;
  return focus.nodeIds.filter((id) => index.nodes.has(id)).length >= 2;
}

/** Resolves the ordered finding list for stepping: summary order/filter, falling back to all open findings. */
function steppingList(index: AtlasIndex, current: Finding | undefined): Finding[] {
  const filter = useUi.getState().findingFilter;
  const visible = summaryFindings(index.atlas);
  const filtered = orderedSummaryFindings(index.nodes, visible, filter);
  if (!current || current.dismissed || filtered.some((item) => item.id === current.id)) {
    return filtered;
  }
  return orderedSummaryFindings(index.nodes, visible, "all");
}

const FILTER_LABEL: Record<FindingFilter, string> = {
  all: "Findings",
  error: "Errors",
  warning: "Warnings",
  info: "Notes",
};

/** Opens a finding directly on its file/line (or node Findings tab) and records it as the active open finding. */
export function openFindingItem(
  index: AtlasIndex,
  finding: Finding,
  options?: { focus?: boolean },
): void {
  const ui = useUi.getState();
  const list = steppingList(index, finding);
  const at = list.findIndex((item) => item.id === finding.id);
  if (at !== -1) lastOpenAnchor = { findingId: finding.id, index: at };
  const node = index.nodes.get(finding.nodeId);
  const hasFile =
    finding.file !== null &&
    node !== undefined &&
    hasFiles(node) &&
    node.files.some((file) => file.path === finding.file);
  if (!hasFile) {
    const scope = finding.dismissed ? `node-dismissed:${finding.nodeId}` : `node:${finding.nodeId}`;
    ui.openFindingGroup(`${scope}|${findingGroupKey(finding)}`);
  }
  ui.select(finding.nodeId, {
    reveal: true,
    tab: hasFile ? "read" : "findings",
    findingId: finding.id,
  });
  if (hasFile && finding.file) {
    ui.openFileAt(
      finding.nodeId,
      finding.file,
      finding.line,
      [],
      null,
      null,
      options?.focus ?? true,
      finding.id,
    );
  }
}

/** Steps to the previous or next open finding in summary order. Returns false when nothing can step. */
export function stepOpenFinding(index: AtlasIndex, delta: -1 | 1): boolean {
  const currentId = useUi.getState().openFindingId;
  if (currentId === null) return false;
  const current = index.atlas.findings.find((item) => item.id === currentId);
  const list = steppingList(index, current);
  if (list.length === 0) return false;
  const at = list.findIndex((item) => item.id === currentId);
  if (at !== -1 && list.length < 2) return false;
  let next: Finding | undefined;
  if (at !== -1) {
    next = list[(at + delta + list.length) % list.length];
  } else if (lastOpenAnchor?.findingId === currentId) {
    const anchor = lastOpenAnchor.index;
    next = delta > 0 ? (list[anchor] ?? list[0]) : list[(anchor - 1 + list.length) % list.length];
  } else {
    next = delta > 0 ? list[0] : list.at(-1);
  }
  if (!next) return false;
  openFindingItem(index, next, { focus: true });
  focusInspector();
  return true;
}

/**
 * Dismisses the active open finding and steps smoothly to the next open finding (or previous if it
 * was the last; clears `openFindingId` if none remain), keeping Undo in the toast to restore it.
 */
export function dismissOpenFinding(index: AtlasIndex, finding: Finding): void {
  const filter = useUi.getState().findingFilter;
  const list = steppingList(index, finding);
  const at = list.findIndex((item) => item.id === finding.id);
  if (at !== -1) lastOpenAnchor = { findingId: finding.id, index: at };

  let nextId: string | null = null;
  if (at !== -1 && list.length > 1) {
    nextId = (list[at + 1] ?? list[at - 1])?.id ?? null;
  } else {
    const afterDismiss = summaryFindings(index.atlas).map((item) =>
      item.id === finding.id ? { ...item, dismissed: true } : item,
    );
    nextId = orderedSummaryFindings(index.nodes, afterDismiss, filter)[0]?.id ?? null;
  }

  const node = index.nodes.get(finding.nodeId);
  const undoFocus = [
    node ? findingGroupSelector(laneStop(hueOf(node))) : null,
    findingGroupSelector(`node:${finding.nodeId}|${findingGroupKey(finding)}`),
  ];
  void setFindingDismissed({
    findingId: finding.id,
    dismissed: true,
    title: finding.title,
    undoFocus,
    onApplied: () => {
      if (useUi.getState().openFindingId !== finding.id) return;
      const freshAtlas = queryClient.getQueryData<Atlas>(["atlas"]);
      const freshIndex = freshAtlas ? buildIndex(freshAtlas) : index;
      const next =
        nextId !== null
          ? freshIndex.atlas.findings.find((item) => item.id === nextId && !item.dismissed)
          : undefined;
      if (next) {
        openFindingItem(freshIndex, next, { focus: true });
        focusInspector();
      } else {
        useUi.getState().setOpenFindingId(null);
        focusInspector();
      }
    },
    onUndo: () => {
      const freshAtlas = queryClient.getQueryData<Atlas>(["atlas"]);
      if (useUi.getState().selectedId !== null && freshAtlas) {
        const freshIndex = buildIndex(freshAtlas);
        const restored = freshAtlas.findings.find((item) => item.id === finding.id);
        if (restored) {
          openFindingItem(freshIndex, restored, { focus: true });
          focusInspector();
          return;
        }
      }
      focusAfterAtlas([findingSelector(finding.id), ...undoFocus, ...UNDO_FALLBACKS], (atlas) => {
        const item = atlas.findings.find((candidate) => candidate.id === finding.id);
        return !item || !item.dismissed;
      });
    },
  });
}

/**
 * Stationary finding stepper pinned at the top of the side panel while a finding is open, keeping
 * `Previous`, the fixed-width counter and `Next` at one exact position across every file and tab.
 */
export function FindingStepperBar({ index, finding }: { index: AtlasIndex; finding: Finding }) {
  const filter = useUi((state) => state.findingFilter);
  const mapFocus = useUi((state) => state.mapFocus);
  const visible = summaryFindings(index.atlas);
  const filtered = orderedSummaryFindings(index.nodes, visible, filter);
  const usingFiltered = finding.dismissed || filtered.some((item) => item.id === finding.id);
  const list = usingFiltered ? filtered : orderedSummaryFindings(index.nodes, visible, "all");
  if (list.length === 0) return null;

  const at = list.findIndex((item) => item.id === finding.id);
  const canStep = list.length > 1 || (at === -1 && list.length > 0);
  const bracketKeys = canStep && !mapFocusSteppable(index, mapFocus);
  const counterWidth = `${2 * String(list.length).length + 3}ch`;
  const contextLabel = finding.dismissed
    ? "Dismissed finding"
    : usingFiltered
      ? FILTER_LABEL[filter]
      : "Findings";

  return (
    <div
      data-finding-stepper
      role="region"
      aria-label="Finding navigation"
      className="flex h-[min(2.25rem,40px)] shrink-0 items-center gap-2 border-b border-hairline bg-canvas px-3 touch:h-[44px]"
    >
      <div className="flex shrink-0 items-center gap-0.5">
        <IconButton
          label="Previous finding"
          {...(bracketKeys ? { keys: "[" } : {})}
          side="bottom"
          size="sm"
          disabled={!canStep}
          onClick={() => stepOpenFinding(index, -1)}
        >
          <ChevronLeft size={14} aria-hidden />
        </IconButton>
        <span
          data-finding-counter
          className="cap-box text-center text-[0.75rem] font-medium whitespace-nowrap text-ink-primary tabular-nums"
          style={{ width: counterWidth }}
        >
          {at !== -1 ? `${at + 1} / ${list.length}` : `– / ${list.length}`}
        </span>
        <IconButton
          label="Next finding"
          {...(bracketKeys ? { keys: "]" } : {})}
          side="bottom"
          size="sm"
          disabled={!canStep}
          onClick={() => stepOpenFinding(index, 1)}
        >
          <ChevronRight size={14} aria-hidden />
        </IconButton>
      </div>
      <span className="min-w-0 truncate text-[0.75rem] text-ink-muted">
        {contextLabel}
        {!bracketKeys && canStep ? (
          <span className="ml-1.5 text-ink-muted touch:hidden">(map uses [ ])</span>
        ) : null}
      </span>
    </div>
  );
}

/** Quiet un-filled inline note shown in document flow when a finding is opened in the inspector. */
export function FindingCallout({
  index,
  finding,
  className = "",
}: {
  index: AtlasIndex;
  finding: Finding;
  className?: string;
}) {
  return (
    <div
      role="region"
      aria-label="Open finding"
      data-finding-callout={finding.id}
      data-highlight-ignore
      className={`rounded-md border border-hairline bg-transparent px-2.5 py-2 text-left font-sans text-[0.8125rem] leading-snug text-ink-secondary ${className}`}
    >
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1.5">
        <div className="flex min-w-0 flex-[1_1_12rem] items-start gap-2">
          <SeverityMark severity={finding.severity} onCap="text-[0.84375rem] leading-snug" />
          <div className="min-w-0 flex-1">
            <div className="text-[0.84375rem] leading-snug font-medium [overflow-wrap:anywhere] text-ink-primary">
              {finding.title}
              {finding.dismissed ? (
                <span className="ml-1.5 rounded-sm border border-edge px-1 py-px text-[0.71875rem] font-normal text-ink-muted">
                  dismissed
                </span>
              ) : null}
            </div>
            <div className="mt-0.5 text-[0.8125rem] leading-snug [overflow-wrap:anywhere] text-ink-secondary">
              <Rich text={finding.detail} />
            </div>
          </div>
        </div>
        <button
          type="button"
          data-finding-callout-dismiss
          className="pressable ml-auto inline-flex h-[min(1.75rem,36px)] shrink-0 items-center gap-1.5 rounded-md px-2 text-[0.78125rem] font-medium text-ink-secondary hover:bg-surface hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => {
            if (!finding.dismissed) {
              dismissOpenFinding(index, finding);
            } else {
              void setFindingDismissed({
                findingId: finding.id,
                dismissed: false,
                title: finding.title,
              });
            }
          }}
        >
          {finding.dismissed ? (
            <RotateCcw size={13} aria-hidden />
          ) : (
            <EyeOff size={13} aria-hidden />
          )}
          <span>{finding.dismissed ? "Bring back" : "Dismiss"}</span>
        </button>
      </div>
    </div>
  );
}
