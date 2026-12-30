import { ChevronDown, EyeOff, RotateCcw } from "lucide-react";
import { Component, createRef, useCallback, useRef, type MouseEvent, type ReactNode } from "react";
import type { Finding } from "../../../shared/atlas.ts";
import { setFindingDismissed } from "../api/queries.ts";
import { matchingInspectorScroll, useUi } from "../state/ui.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import { findingGroupKey, groupFindings, type FindingGroup } from "../utils/findingGroups.ts";
import {
  findingGroupSelector,
  findingSelector,
  findingStopSelector,
  focusInspector,
  rememberReturnFocus,
  scrollIntoReadingView,
} from "../utils/focus.ts";
import { plural } from "../utils/format.ts";
import { DUR_BASE, DUR_MID, prefersReducedMotion } from "../utils/motion.ts";
import { IconButton } from "./Button.tsx";
import { dismissOpenFinding, openFindingItem } from "./FindingCallout.tsx";
import { Fold } from "./Fold.tsx";
import { CapLine, SEVERITY_LABEL, SeverityMark } from "./Marks.tsx";
import { Rich } from "./Rich.tsx";

const STOPS = "[data-finding-open], [data-finding-group-toggle]";
/** A finding's title line, which its marks centre on. */
const TITLE_LINE = "text-[0.875rem] leading-snug";

/**
 * The finding or group header nearest the row, next one first, so focus steps on through the list
 * and across group boundaries. The header of the row's own group is skipped: that group may not
 * survive the change.
 */
function neighbourOf(row: Element | null): string | null {
  const list = row?.closest("[data-findings-list]");
  const own = row?.querySelector("[data-finding-open]");
  if (!list || !own) return null;
  const ownToggle = row
    ?.closest("[data-finding-group]")
    ?.querySelector("[data-finding-group-toggle]");
  const stops = [...list.querySelectorAll(STOPS)].filter((stop) => stop !== ownToggle);
  const at = stops.indexOf(own);
  const next = stops[at + 1] ?? stops[at - 1];
  return next ? findingStopSelector(next) : null;
}

/** Captures the next focus target before the row unmounts, resolved after the updated list renders. */
function focusTargetsAfterUpdate(
  event: MouseEvent<HTMLElement>,
  findingId: string,
  dismissing: boolean,
  showNode: boolean,
  groupKey: string,
): (string | null)[] {
  const neighbour = neighbourOf(event.currentTarget.closest("li[data-finding-row]"));
  if (dismissing) {
    return [neighbour, "[data-dismissed-toggle]", "#findings-title", "#inspector-title"];
  }
  if (!showNode) {
    // Bringing back the sole dismissed finding in Details unmounts the disclosure and restores Findings.
    return [
      neighbour,
      '[data-inspector-tab="findings"]',
      findingSelector(findingId),
      "#inspector-title",
    ];
  }
  return [
    neighbour,
    "[data-dismissed-toggle]",
    findingSelector(findingId),
    findingGroupSelector(`open|${groupKey}`),
    "#findings-title",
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
  showNode,
  grouped = false,
  folded,
  activeFindingId = null,
  activeFindingNonce = 0,
}: {
  index: AtlasIndex;
  finding: Finding;
  /** Name the node the finding belongs to; off inside that node's own inspector. */
  showNode: boolean;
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

  const docSameFile =
    node?.kind === "doc" &&
    finding.file !== null &&
    (finding.file === node.name || node.name.endsWith(`/${finding.file}`));
  const fileLocation = finding.file
    ? docSameFile
      ? finding.line
        ? `line ${finding.line}`
        : null
      : `${finding.file}${finding.line ? `:${finding.line}` : ""}`
    : null;
  const where = [
    node?.name,
    finding.file
      ? docSameFile
        ? finding.line
          ? `line ${finding.line}`
          : null
        : `${finding.file}${finding.line ? ` line ${finding.line}` : ""}`
      : null,
  ]
    .filter(Boolean)
    .join(", ");
  const dismissedNote = finding.dismissed ? " (dismissed)" : "";
  const detailLabel = finding.detail.replaceAll("`", "").replace(/\.$/, "");
  const openLabel = `${finding.title}: ${detailLabel}${dismissedNote}, ${where}`;
  const actionVerb = finding.dismissed ? "Bring back" : "Dismiss";
  const actionLabel = grouped
    ? `${actionVerb}: ${finding.title}: ${detailLabel}, ${where}`
    : `${actionVerb}: ${finding.title}, ${where}`;

  const open = () => {
    if (showNode) rememberReturnFocus(findingSelector(finding.id));
    openFindingItem(index, finding);
    focusInspector();
  };

  const location =
    (showNode && node) || fileLocation ? (
      <span
        className={`flex flex-wrap gap-x-3 font-mono text-[0.75rem] leading-snug text-ink-muted ${grouped ? "mt-0.5" : "mt-1"}`}
      >
        {showNode && node ? (
          <span className="max-w-full font-sans text-[0.78125rem] [overflow-wrap:anywhere]">
            {node.name}
          </span>
        ) : null}
        {fileLocation ? (
          <span className="max-w-full [overflow-wrap:anywhere]">{fileLocation}</span>
        ) : null}
      </span>
    ) : null;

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
          {location}
        </button>
      </div>
      <div className="relative z-[1]">
        <IconButton
          label={actionVerb}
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
            const focusAfter = focusTargetsAfterUpdate(
              event,
              finding.id,
              dismissing,
              showNode,
              groupKey,
            );
            void setFindingDismissed({
              findingId: finding.id,
              dismissed: dismissing,
              title: finding.title,
              focusAfter,
              undoFocus: [
                findingGroupSelector(`open|${groupKey}`),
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
  showNode,
  scope,
  folded,
  activeFindingId = null,
  activeFindingNonce = 0,
}: {
  index: AtlasIndex;
  group: FindingGroup;
  showNode: boolean;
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
              showNode={showNode}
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

const FLIP_ID = "finding-flip";
/** `--ease-out-soft`; the Web Animations API cannot read a CSS variable. */
const EASE_OUT_SOFT = "cubic-bezier(0.22, 1, 0.36, 1)";
/** Past this, a glide sweeps across the panel, so the row fades in where it lands instead. */
const MAX_GLIDE_PX = 120;

/**
 * Fades a row in where it lands. `covered` px of its foot still lie under rows gliding down out of
 * its way, so it is revealed from the top in step with their glide, and two rows never draw over
 * each other.
 */
function fadeIn(item: HTMLElement, covered = 0): void {
  if (covered < 0.5) {
    item.animate(
      [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: DUR_BASE, easing: EASE_OUT_SOFT, id: FLIP_ID },
    );
    return;
  }
  item.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: DUR_BASE,
    easing: EASE_OUT_SOFT,
    id: FLIP_ID,
  });
  item.animate([{ clipPath: `inset(0 0 ${covered}px 0)` }, { clipPath: "inset(0 0 0 0)" }], {
    duration: DUR_MID,
    easing: EASE_OUT_SOFT,
    id: FLIP_ID,
  });
}

/**
 * How far rows gliding down still overlap the foot of `item` when the glide starts. Each such row
 * moves on the same curve and duration as the reveal, so clipping that much and easing it to none
 * keeps the item's visible edge at or above their tops throughout.
 */
function coveredFoot(
  item: HTMLElement,
  boxes: ReadonlyMap<HTMLElement, DOMRect>,
  shift: ReadonlyMap<HTMLElement, number>,
): number {
  const box = boxes.get(item);
  if (!box) return 0;
  const own = shift.get(item.parentElement?.closest<HTMLElement>("[data-flip]") ?? item) ?? 0;
  let covered = 0;
  for (const [other, moved] of shift) {
    const otherBox = boxes.get(other);
    if (!otherBox || other.contains(item) || item.contains(other)) continue;
    const gap = otherBox.top - box.bottom;
    // A row below this one starts drawn `lag` px above its place, relative to this row's own glide.
    const lag = own - moved;
    if (gap >= -0.5 && lag > 0) covered = Math.max(covered, lag - gap);
  }
  return Math.min(box.height, Math.max(0, covered));
}

/** Each row's and group's top, by `data-flip` key, relative to the list, as drawn this frame. */
function measureTops(list: HTMLElement): Map<string, number> {
  const top = list.getBoundingClientRect().top;
  const tops = new Map<string, number>();
  for (const item of list.querySelectorAll<HTMLElement>("[data-flip]")) {
    tops.set(item.dataset.flip ?? "", item.getBoundingClientRect().top - top);
  }
  return tops;
}

/**
 * Glides rows that moved a little from where they were drawn to where they now sit, and fades new
 * rows and rows that moved far in where they land.
 * A row inside a group that also moves takes only its own share, so offsets never add up twice.
 */
function playMoves(list: HTMLElement, before: Map<string, number>): void {
  const items = [...list.querySelectorAll<HTMLElement>("[data-flip]")];
  for (const item of items) {
    for (const animation of item.getAnimations()) {
      if (animation.id === FLIP_ID) animation.cancel();
    }
  }
  const top = list.getBoundingClientRect().top;
  // Where everything sits, measured before any glide offsets a box.
  const boxes = new Map(items.map((item) => [item, item.getBoundingClientRect()]));
  const shift = new Map<HTMLElement, number>();
  for (const item of items) {
    const was = before.get(item.dataset.flip ?? "");
    const box = boxes.get(item);
    if (was !== undefined && box) shift.set(item, was - (box.top - top));
  }
  const faded = new Set<HTMLElement>();
  for (const item of items) {
    const owner = item.parentElement?.closest<HTMLElement>("[data-flip]");
    const parent = owner && list.contains(owner) ? owner : null;
    // A row inside a group that fades in fades with it.
    if (parent && faded.has(parent)) continue;
    const moved = shift.get(item);
    if (moved === undefined) {
      const keepsRows = [...item.querySelectorAll<HTMLElement>("[data-flip]")].some((inner) =>
        before.has(inner.dataset.flip ?? ""),
      );
      if (keepsRows) continue;
      faded.add(item);
      fadeIn(item, coveredFoot(item, boxes, shift));
      continue;
    }
    const dy = moved - (parent ? (shift.get(parent) ?? 0) : 0);
    if (Math.abs(dy) < 0.5) continue;
    if (Math.abs(dy) > MAX_GLIDE_PX) {
      faded.add(item);
      fadeIn(item);
      continue;
    }
    item.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], {
      duration: DUR_MID,
      easing: EASE_OUT_SOFT,
      id: FLIP_ID,
    });
  }
}

interface MovingListProps {
  /** Changes when rows come, go or regroup; other renders measure nothing. */
  layoutKey: string;
  label: string | undefined;
  stops: boolean;
  className: string;
  children: ReactNode;
}

/**
 * The list element of `FindingList`. A class, because only `getSnapshotBeforeUpdate` reads the
 * page after React has the new rows and before it changes the DOM, which is where a glide starts.
 */
class MovingList extends Component<MovingListProps> {
  private readonly list = createRef<HTMLUListElement>();

  override getSnapshotBeforeUpdate(previous: MovingListProps): Map<string, number> | null {
    const list = this.list.current;
    if (!list || previous.layoutKey === this.props.layoutKey || prefersReducedMotion()) {
      return null;
    }
    if (!list.checkVisibility({ visibilityProperty: true })) return null;
    return measureTops(list);
  }

  override componentDidUpdate(
    _previous: MovingListProps,
    _state: unknown,
    before: Map<string, number> | null,
  ): void {
    if (before && this.list.current) playMoves(this.list.current, before);
  }

  override render() {
    const { label, stops, className, children } = this.props;
    return (
      <ul
        ref={this.list}
        aria-label={label}
        data-findings-list={stops ? "" : undefined}
        className={className || undefined}
      >
        {children}
      </ul>
    );
  }
}

/**
 * Findings grouped by check. A check that fired once is a plain row; one that fired more often is
 * a header over its rows. Focus after a dismissal steps within the nearest `[data-findings-list]`.
 * When rows come or go, the rest glide to their new places.
 */
export function FindingList({
  index,
  findings,
  showNode,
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
  showNode: boolean;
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
            showNode={showNode}
            folded={folded}
            activeFindingId={activeFindingId}
            activeFindingNonce={activeFindingNonce}
          />
        ) : (
          <GroupItem
            key={group.key}
            index={index}
            group={group}
            showNode={showNode}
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
