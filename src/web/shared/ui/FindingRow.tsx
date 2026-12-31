import { ChevronDown, EyeOff, RotateCcw } from "lucide-react";
import { useCallback, useRef, type MouseEvent } from "react";
import type { Finding } from "../../../shared/atlas.ts";
import { setFindingDismissed } from "../api/queries.ts";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import { findingGroupKey, groupFindings, type FindingGroup } from "../utils/findingGroups.ts";
import { findingLabels } from "../utils/findingLabels.ts";
import {
  findingGroupSelector,
  findingSelector,
  focusInspector,
  neighbourStop,
  scrollIntoReadingView,
} from "../utils/focus.ts";
import { plural } from "../utils/format.ts";
import { laneStop } from "../utils/ledger.ts";
import { IconButton } from "./Button.tsx";
import { dismissOpenFinding, openFindingItem } from "./FindingCallout.tsx";
import { Fold } from "./Fold.tsx";
import { CapLine, hueOf, SEVERITY_LABEL, SeverityMark } from "./Marks.tsx";
import { MovingList } from "./MovingList.tsx";
import { Rich } from "./Rich.tsx";

/** A finding's title line, which its marks centre on. */
const TITLE_LINE = "text-[0.875rem] leading-snug";

/** Captures the next focus target before the row unmounts, resolved after the updated list renders. */
function focusTargetsAfterUpdate(
  event: MouseEvent<HTMLElement>,
  findingId: string,
  dismissing: boolean,
): (string | null)[] {
  const neighbour = neighbourStop(event.currentTarget.closest("li[data-finding-row]"));
  if (dismissing) return [neighbour, "[data-dismissed-toggle]", "#inspector-title"];
  // Bringing back the sole dismissed finding in Details unmounts the disclosure and restores Findings.
  return [
    neighbour,
    '[data-inspector-tab="findings"]',
    findingSelector(findingId),
    "#inspector-title",
  ];
}

function DismissedBadge() {
  return (
    <span className="ml-2 rounded-sm border border-edge px-1 py-px text-[0.71875rem] font-normal text-ink-muted">
      dismissed
    </span>
  );
}

function FindingRow({
  index,
  finding,
  grouped = false,
  folded,
  activeFindingId = null,
  activeFindingNonce = 0,
}: {
  index: AtlasIndex;
  finding: Finding;
  /** Under a group header that already carries the title and severity, so the row leads with its detail. */
  grouped?: boolean;
  /** Inside a shut fold: the row stays mounted but is no focus stop or focus target. */
  folded: boolean;
  /** Finding ID currently located in the inspector's Findings tab, highlighted in place. */
  activeFindingId?: string | null;
  /** Bumped on each finding open/step so re-locating the same row scrolls back to it. */
  activeFindingNonce?: number;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const lastLocatedRef = useRef<string | null>(null);
  const isLocated = activeFindingId === finding.id && !folded;
  const node = index.nodes.get(finding.nodeId);

  const bindRow = useCallback(
    (element: HTMLLIElement | null) => {
      rowRef.current = element;
      if (!isLocated) {
        lastLocatedRef.current = null;
        return;
      }
      if (!element) return;
      const key = `${finding.id}:${activeFindingNonce}`;
      if (lastLocatedRef.current === key) return;
      if (lastLocatedRef.current === null && matchingInspectorScroll(useUi.getState()) !== null) {
        lastLocatedRef.current = key;
        return;
      }
      lastLocatedRef.current = key;
      const scroller = element.closest("aside");
      if (scroller) scrollIntoReadingView(scroller, element, null);
      else element.scrollIntoView({ block: "nearest" });
      element.focus({ preventScroll: true });
    },
    [finding.id, isLocated, activeFindingNonce],
  );

  const { detail, location, open: openLabel, verb, where } = findingLabels(node, finding);
  const actionLabel = grouped
    ? `${verb}: ${finding.title}: ${detail}, ${where}`
    : `${verb}: ${finding.title}, ${where}`;

  const open = () => {
    openFindingItem(index, finding);
    focusInspector();
  };

  return (
    <li
      ref={bindRow}
      data-finding-row
      data-flip={`f:${finding.id}`}
      data-severity={grouped ? undefined : finding.severity}
      data-line-mark={isLocated ? "true" : undefined}
      aria-current={isLocated ? "location" : undefined}
      tabIndex={isLocated ? -1 : undefined}
      className={`group relative isolate flex gap-2.5 rounded-lg px-2.5 outline-none ${grouped ? "py-1.5" : "py-2"} ${
        isLocated
          ? "bg-surface-elevated shadow-[inset_0_0_0_1px_var(--color-control-edge)] hover:bg-surface-elevated"
          : "hover:bg-surface"
      }`}
    >
      {grouped ? null : <SeverityMark severity={finding.severity} onCap={TITLE_LINE} />}
      <div className="min-w-0 flex-1 self-baseline">
        <button
          type="button"
          data-finding-open={folded ? undefined : finding.id}
          data-finding-dismissed={finding.dismissed ? "" : undefined}
          aria-label={openLabel}
          onClick={open}
          data-press="row"
          className="pressable flex w-full flex-col justify-center text-left leading-snug [overflow-wrap:anywhere] after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ink-primary touch:min-h-[44px]"
        >
          {grouped ? (
            <span className="text-[0.84375rem] text-ink">
              <Rich text={finding.detail} />
            </span>
          ) : (
            <>
              <span className="text-[0.875rem] font-medium text-ink-primary">
                {finding.title}
                {finding.dismissed ? <DismissedBadge /> : null}
              </span>
              <span className="mt-0.5 text-[0.84375rem] text-ink-secondary">
                <Rich text={finding.detail} />
              </span>
            </>
          )}
          {location ? (
            <span
              className={`max-w-full font-mono text-[0.75rem] leading-snug [overflow-wrap:anywhere] text-ink-muted ${grouped ? "mt-0.5" : "mt-1"}`}
            >
              {location}
            </span>
          ) : null}
        </button>
      </div>
      <div className="relative z-[1]">
        <IconButton
          label={verb}
          aria-label={actionLabel}
          side="top"
          align="end"
          tipAnchor={rowRef}
          className="size-[min(2rem,40px)] touch:size-[44px]"
          onClick={(event) => {
            const dismissing = !finding.dismissed;
            if (dismissing && activeFindingId === finding.id) {
              dismissOpenFinding(index, finding);
              return;
            }
            const groupKey = findingGroupKey(finding);
            const focusAfter = focusTargetsAfterUpdate(event, finding.id, dismissing);
            void setFindingDismissed({
              findingId: finding.id,
              dismissed: dismissing,
              title: finding.title,
              focusAfter,
              undoFocus: [
                node ? findingGroupSelector(laneStop(hueOf(node))) : null,
                findingGroupSelector(`node:${finding.nodeId}|${groupKey}`),
              ],
            });
          }}
        >
          {finding.dismissed ? (
            <RotateCcw size={14} aria-hidden />
          ) : (
            <EyeOff size={14} aria-hidden />
          )}
        </IconButton>
      </div>
    </li>
  );
}

/** Findings from one check: a header with the title and count that folds the rows under it. */
function GroupItem({
  index,
  group,
  scope,
  folded,
  activeFindingId = null,
  activeFindingNonce = 0,
}: {
  index: AtlasIndex;
  group: FindingGroup;
  scope: string;
  folded: boolean;
  activeFindingId?: string | null;
  activeFindingNonce?: number;
}) {
  const groupId = `${scope}|${group.key}`;
  const open = useUi((state) => state.openFindingGroups.includes(groupId));
  const toggleFindingGroup = useUi((state) => state.toggleFindingGroup);
  const rowsId = `finding-group-${scope}-${group.key}`.replace(/[^\w-]/g, "-");
  const dismissed = group.findings.every((finding) => finding.dismissed);
  const count = group.findings.length;
  return (
    <li data-finding-group data-flip={`g:${group.key}`} data-severity={group.severity}>
      <button
        type="button"
        data-finding-group-toggle={folded ? undefined : groupId}
        aria-expanded={open}
        aria-controls={rowsId}
        aria-label={`${SEVERITY_LABEL[group.severity]}: ${group.title}${dismissed ? " (dismissed)" : ""}, ${plural(count, "finding")}`}
        className="group/head pressable flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-surface focus-visible:outline-offset-[-2px] touch:min-h-[44px]"
        onClick={() => toggleFindingGroup(groupId)}
      >
        <SeverityMark severity={group.severity} onCap={TITLE_LINE} />
        <span className="min-w-0 flex-1 self-baseline text-[0.875rem] leading-snug font-medium [overflow-wrap:anywhere] text-ink-primary">
          {group.title}
          {dismissed ? <DismissedBadge /> : null}
        </span>
        <span className="shrink-0 self-baseline text-[0.8125rem] leading-snug text-ink-muted tabular-nums">
          {count}
        </span>
        <CapLine line={TITLE_LINE}>
          <ChevronDown
            size={15}
            aria-hidden
            className={`block text-ink-muted transition-transform duration-(--dur-mid) ease-out-soft group-hover/head:text-ink-primary ${open ? "" : "-rotate-90"}`}
          />
        </CapLine>
      </button>
      <Fold open={open} id={rowsId}>
        <ul className="mb-1 ml-[13.5px] border-l border-edge pl-[4px]">
          {group.findings.map((finding) => (
            <FindingRow
              key={finding.id}
              index={index}
              finding={finding}
              grouped
              folded={folded || !open}
              activeFindingId={activeFindingId}
              activeFindingNonce={activeFindingNonce}
            />
          ))}
        </ul>
      </Fold>
    </li>
  );
}

/**
 * Findings grouped by check. A check that fired once is a plain row; one that fired more often is
 * a header over its rows. Focus after a dismissal steps within the nearest `[data-findings-list]`.
 * When rows come or go, the rest glide to their new places.
 */
export function FindingList({
  index,
  findings,
  scope,
  label,
  stops = true,
  folded = false,
  activeFindingId = null,
  activeFindingNonce = 0,
  className = "",
}: {
  index: AtlasIndex;
  findings: readonly Finding[];
  /** Keeps group headers apart from the same check's header in another list on the page. */
  scope: string;
  label?: string;
  /** Whether this list bounds where focus steps after a dismissal; off when a wrapper does. */
  stops?: boolean;
  /** Inside a shut fold, so no row or header is a focus stop. */
  folded?: boolean;
  /** Active open finding highlighted in place when this list belongs to the Findings tab. */
  activeFindingId?: string | null;
  /** Bumped on each explicit finding open/step to re-scroll the active row into view. */
  activeFindingNonce?: number;
  className?: string;
}) {
  const groups = groupFindings(findings, index.atlas.findings);
  const layoutKey = groups
    .map((group) => `${group.key}:${group.findings.map((finding) => finding.id).join(",")}`)
    .join("|");
  return (
    <MovingList layoutKey={layoutKey} label={label} stops={stops} className={className}>
      {groups.map((group) =>
        group.findings.length === 1 && group.findings[0] ? (
          <FindingRow
            key={group.findings[0].id}
            index={index}
            finding={group.findings[0]}
            folded={folded}
            activeFindingId={activeFindingId}
            activeFindingNonce={activeFindingNonce}
          />
        ) : (
          <GroupItem
            key={group.key}
            index={index}
            group={group}
            scope={scope}
            folded={folded}
            activeFindingId={activeFindingId}
            activeFindingNonce={activeFindingNonce}
          />
        ),
      )}
    </MovingList>
  );
}
