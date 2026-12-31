import { Bot, Check, ChevronDown, Copy, RotateCcw, Wrench, type LucideIcon } from "lucide-react";
import { useRef, type MouseEvent, type ReactNode } from "react";
import type { AtlasNode, Finding } from "../../../shared/atlas.ts";
import { setFindingDismissed } from "../../shared/api/queries.ts";
import { useUi } from "../../shared/state/ui.ts";
import { IconButton } from "../../shared/ui/Button.tsx";
import { CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { openFindingItem } from "../../shared/ui/FindingCallout.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { EyeOff, NotebookText, Plug, ScrollText, Sparkles } from "../../shared/ui/mapIcons.tsx";
import { hueOf, KIND_COLOR, SeverityMark, type KindHue } from "../../shared/ui/Marks.tsx";
import { MovingList } from "../../shared/ui/MovingList.tsx";
import { PathLine } from "../../shared/ui/PathText.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { countBySeverity, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { findingsPrompt } from "../../shared/utils/chatPrompt.ts";
import { findingGroupKey } from "../../shared/utils/findingGroups.ts";
import { findingLabels } from "../../shared/utils/findingLabels.ts";
import {
  findingGroupSelector,
  findingSelector,
  focusInspector,
  neighbourStop,
  rememberReturnFocus,
} from "../../shared/utils/focus.ts";
import { plural, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import {
  buildLedger,
  findingTarget,
  lanesOpenAtFirst,
  laneStop,
  SEVERITIES,
  sharedNameFolders,
  summaryFindings,
  type LedgerItem,
  type LedgerLane,
} from "../../shared/utils/ledger.ts";
import { previewHandlers } from "../../shared/utils/mapPreview.ts";

const LANE_ICON: Record<KindHue, LucideIcon> = {
  provider: Bot,
  doc: ScrollText,
  note: NotebookText,
  skill: Sparkles,
  mcp: Plug,
  tool: Wrench,
};

const SEVERITY_NOUN = { error: "error", warning: "warning", info: "note" } as const;

/** A finding's title line, which its mark centres on. */
const TITLE_LINE = "text-[0.84375rem] leading-snug";
const LANE_ROW =
  "flex min-h-[42px] w-full items-center gap-[11px] py-2 pr-[14px] pl-[18px] text-left touch:min-h-[44px]";
/** Hidden until its row is pointed at or focused, and always there on touch. */
const ON_HOVER = "opacity-0 focus-visible:opacity-100 touch:opacity-100";

function LedgerRow({
  index,
  node,
  name,
  finding,
  folded,
  keepLanes,
}: {
  index: AtlasIndex;
  node: AtlasNode;
  /** The item's name, with its folder where two items share one. */
  name: string;
  finding: Finding;
  /** Inside a shut lane, where the row is no focus stop. */
  folded: boolean;
  keepLanes: () => void;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const {
    detail,
    location,
    source,
    open: openLabel,
    verb,
    where,
  } = findingLabels(node, finding, name);
  const target = findingTarget(finding);
  const from = source !== null && finding.file !== target ? source : null;

  const toggleDismissed = (event: MouseEvent<HTMLElement>) => {
    const dismissing = !finding.dismissed;
    const row = event.currentTarget.closest("li[data-finding-row]");
    keepLanes();
    void setFindingDismissed({
      findingId: finding.id,
      dismissed: dismissing,
      title: finding.title,
      focusAfter: [
        neighbourStop(row, dismissing ? "*" : "[data-finding-dismissed]"),
        // A finding brought back stays in its row, unless the severity filter hides it.
        dismissing ? null : findingSelector(finding.id),
        "[data-dismissed-toggle]",
        "#findings-title",
      ],
      undoFocus: [
        findingGroupSelector(laneStop(hueOf(node))),
        findingGroupSelector(`node:${node.id}|${findingGroupKey(finding)}`),
      ],
    });
  };

  return (
    <li
      ref={rowRef}
      data-finding-row
      data-flip={`f:${finding.id}`}
      data-severity={finding.severity}
      className="group/row flex items-center rounded-lg pr-0.5 hover:bg-surface"
    >
      <button
        type="button"
        data-finding-open={folded ? undefined : finding.id}
        data-finding-dismissed={finding.dismissed ? "" : undefined}
        data-press="row"
        aria-label={openLabel}
        className="pressable flex min-w-0 flex-1 gap-2.5 rounded-lg py-1.5 pr-1.5 pl-2.5 text-left focus-visible:outline-offset-[-2px] touch:min-h-[44px]"
        onClick={() => {
          keepLanes();
          rememberReturnFocus(findingSelector(finding.id));
          openFindingItem(index, finding);
          focusInspector();
        }}
      >
        <SeverityMark severity={finding.severity} hollow={finding.dismissed} onCap={TITLE_LINE} />
        <span
          className="min-w-0 flex-1 self-baseline"
          title={[finding.title, detail, location].filter(Boolean).join("\n")}
        >
          <span
            className={`line-clamp-2 ${TITLE_LINE} ${finding.dismissed ? "text-ink-secondary" : "text-ink-primary"}`}
          >
            {finding.title}
          </span>
          <span className="mt-px flex gap-2 text-[0.75rem] leading-snug text-ink-muted">
            {target ? (
              <>
                <PathLine path={target} />
                {from !== null || finding.line ? (
                  <span className="flex max-w-1/2 shrink-0 font-mono">
                    <span className="truncate">{from}</span>
                    {finding.line ? <span className="shrink-0">:{finding.line}</span> : null}
                  </span>
                ) : null}
              </>
            ) : (
              <span className="min-w-0 truncate">{detail}</span>
            )}
          </span>
        </span>
      </button>
      <IconButton
        label={verb}
        aria-label={`${verb}: ${finding.title}: ${detail}, ${where}`}
        side="top"
        align="end"
        size="sm"
        tipAnchor={rowRef}
        className={`${ON_HOVER} group-focus-within/row:opacity-100 group-hover/row:opacity-100`}
        onClick={toggleDismissed}
      >
        {finding.dismissed ? <RotateCcw size={14} aria-hidden /> : <EyeOff size={14} aria-hidden />}
      </IconButton>
    </li>
  );
}

function ItemGroup({
  index,
  item,
  folder,
  folded,
  keepLanes,
}: {
  index: AtlasIndex;
  item: LedgerItem;
  /** Shown beside the name when another item in the lane has the same one. */
  folder: string | undefined;
  folded: boolean;
  keepLanes: () => void;
}) {
  const { node, open, dismissed } = item;
  const select = useUi((state) => state.select);
  const name = folder === undefined ? node.name : `${node.name} (${folder})`;
  return (
    <li data-flip={`n:${node.id}`} className="mt-1.5 first:mt-0">
      <div className="group/item-head flex items-center gap-0.5 pr-0.5">
        <button
          type="button"
          data-ledger-item={node.id}
          title={name}
          aria-label={name}
          className="pressable flex min-h-[28px] min-w-0 max-w-full items-center gap-2 rounded-md pr-1.5 pl-2.5 text-left font-display text-[0.78125rem] font-medium text-ink-secondary hover:text-ink-primary focus-visible:text-ink-primary focus-visible:outline-offset-[-2px] touch:min-h-[44px]"
          {...previewHandlers([node.id], "inspector")}
          onClick={() => {
            keepLanes();
            rememberReturnFocus(`[data-ledger-item="${CSS.escape(node.id)}"]`);
            select(node.id, { reveal: true });
            focusInspector();
          }}
        >
          <span className={folder === undefined ? "truncate" : "max-w-3/5 shrink-0 truncate"}>
            {node.name}
          </span>
          {folder === undefined ? null : (
            <span className="min-w-0 truncate font-normal text-ink-muted">{folder}</span>
          )}
        </button>
        {open.length > 0 ? (
          <CopyIconButton
            key={`${node.id}:${open.length}`}
            label={`Copy ${name} for chat (${plural(open.length, "finding")})`}
            doneLabel="Copied"
            side="top"
            icon={<Copy size={13} aria-hidden />}
            className="opacity-0 focus-visible:opacity-100 group-focus-within/item-head:opacity-100 group-hover/item-head:opacity-100 touch:hidden"
            getText={() => findingsPrompt(index, open)}
          />
        ) : null}
      </div>
      <ul aria-label={name}>
        {[...open, ...dismissed].map((finding) => (
          <LedgerRow
            key={finding.id}
            index={index}
            node={node}
            name={name}
            finding={finding}
            folded={folded}
            keepLanes={keepLanes}
          />
        ))}
      </ul>
    </li>
  );
}

/** A lane's icon, its name and what follows it, which moves to a second line when large text leaves no room. */
function LaneName({ lane, children }: { lane: LedgerLane; children: ReactNode }) {
  const Icon = LANE_ICON[lane.id];
  return (
    <>
      <Icon size={16} aria-hidden className={`shrink-0 ${KIND_COLOR[lane.id].text}`} />
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-[11px] gap-y-1.5">
        <span className="cap-box text-[0.875rem] font-medium text-ink-primary">
          {lane.label}
          {lane.id === "provider" ? null : (
            <span
              data-ledger-count
              className="ml-1.5 text-[0.8125rem] font-normal text-ink-muted tabular-nums"
            >
              ({lane.nodes.length})
            </span>
          )}
        </span>
        {lane.id === "provider" ? (
          <span className="flex min-w-0 flex-wrap items-center gap-x-[7px] gap-y-1 text-ink-primary">
            {lane.nodes.map((node) =>
              node.kind === "provider" ? (
                <span key={node.id} title={PROVIDER_LABEL[node.provider]}>
                  <ProviderLogo
                    provider={node.provider}
                    size={14}
                    label={PROVIDER_LABEL[node.provider]}
                  />
                </span>
              ) : null,
            )}
          </span>
        ) : null}
        {children}
      </span>
    </>
  );
}

function Tally({ mark, count }: { mark: ReactNode; count: number }) {
  return (
    <span className="flex items-center gap-[5px]">
      {mark}
      <span className="cap-box">{count}</span>
    </span>
  );
}

/** One map lane: a quiet line while nothing in it needs a look, or a header that folds its findings. */
function Lane({
  index,
  lane,
  open,
  keepLanes,
}: {
  index: AtlasIndex;
  lane: LedgerLane;
  open: boolean;
  keepLanes: () => void;
}) {
  const setLedgerLanes = useUi((state) => state.setLedgerLanes);
  if (lane.items.length === 0) {
    return (
      <li
        data-flip={`l:${lane.id}`}
        data-ledger-lane={lane.id}
        className="border-b border-hairline"
      >
        <div className={LANE_ROW}>
          <LaneName lane={lane}>
            {lane.clean ? (
              <span title="Nothing open" className="ml-auto shrink-0 text-ink-muted">
                <Check size={16} aria-hidden />
                <span className="sr-only">Nothing open</span>
              </span>
            ) : null}
          </LaneName>
        </div>
      </li>
    );
  }
  const counts = countBySeverity(lane.items.flatMap((item) => item.open));
  const levels = SEVERITIES.filter((severity) => counts[severity] > 0);
  const dismissed = lane.items.reduce((sum, item) => sum + item.dismissed.length, 0);
  const folders = sharedNameFolders(lane.nodes, index.atlas);
  const rowsId = `ledger-${lane.id}`;
  const name =
    lane.id === "provider"
      ? `${lane.label}: ${lane.nodes.map((node) => node.name).join(", ")}`
      : `${lane.label} (${lane.nodes.length})`;
  const label = [
    name,
    ...levels.map((severity) => plural(counts[severity], SEVERITY_NOUN[severity])),
    ...(dismissed > 0 ? [`${dismissed} dismissed`] : []),
  ].join(", ");
  return (
    <li
      data-finding-group
      data-flip={`l:${lane.id}`}
      data-ledger-lane={lane.id}
      className="border-b border-hairline"
    >
      <button
        type="button"
        data-finding-group-toggle={laneStop(lane.id)}
        aria-expanded={open}
        aria-controls={rowsId}
        aria-label={label}
        className={`group/head pressable ${LANE_ROW} hover:bg-surface focus-visible:outline-offset-[-2px]`}
        onClick={() => setLedgerLanes({ [lane.id]: !open })}
      >
        <LaneName lane={lane}>
          <span className="ml-auto flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1 text-[0.8125rem] text-ink-secondary tabular-nums">
            {levels.map((severity) => (
              <Tally
                key={severity}
                mark={<SeverityMark severity={severity} />}
                count={counts[severity]}
              />
            ))}
            {dismissed > 0 ? (
              <span className="text-ink-muted">
                <Tally mark={<EyeOff size={12} aria-hidden />} count={dismissed} />
              </span>
            ) : null}
          </span>
        </LaneName>
        <ChevronDown
          size={16}
          aria-hidden
          className={`shrink-0 text-ink-muted transition-transform duration-(--dur-mid) ease-out-soft group-hover/head:text-ink-primary ${open ? "" : "-rotate-90"}`}
        />
      </button>
      <Fold open={open} id={rowsId}>
        <ul className="pr-2 pb-2.5 pl-[34px]">
          {lane.items.map((item) => (
            <ItemGroup
              key={item.node.id}
              index={index}
              item={item}
              folder={folders.get(item.node.id)}
              folded={!open}
              keepLanes={keepLanes}
            />
          ))}
        </ul>
      </Fold>
    </li>
  );
}

function DismissedSwitch({ count }: { count: number }) {
  const showDismissed = useUi((state) => state.showDismissed);
  const setShowDismissed = useUi((state) => state.setShowDismissed);
  return (
    <li data-flip="l:dismissed" className="border-b border-hairline">
      <button
        type="button"
        role="switch"
        data-dismissed-toggle
        aria-checked={showDismissed}
        className={`group/switch pressable ${LANE_ROW} text-ink-secondary hover:bg-surface hover:text-ink-primary focus-visible:outline-offset-[-2px]`}
        onClick={() => setShowDismissed(!showDismissed)}
      >
        <EyeOff size={16} aria-hidden className="shrink-0" />
        <span className="cap-box text-[0.875rem]">
          Show dismissed{" "}
          <span className="text-[0.8125rem] text-ink-muted tabular-nums">({count})</span>
        </span>
        <span
          aria-hidden
          className="relative ml-auto h-[18px] w-[30px] shrink-0 rounded-full border border-control-edge transition-colors group-aria-checked/switch:border-ink-primary group-aria-checked/switch:bg-ink-primary"
        >
          <span className="absolute top-[3px] left-[3px] size-[10px] rounded-full bg-control-edge transition-[translate,background-color] group-aria-checked/switch:translate-x-[12px] group-aria-checked/switch:bg-canvas" />
        </span>
      </button>
    </li>
  );
}

/** The whole setup, lane by lane as on the map, with each item's findings under its lane. */
export function SetupLedger({ index }: { index: AtlasIndex }) {
  const filter = useUi((state) => state.findingFilter);
  const showDismissed = useUi((state) => state.showDismissed);
  const chosen = useUi((state) => state.ledgerLanes);
  const setLedgerLanes = useUi((state) => state.setLedgerLanes);

  const findings = summaryFindings(index.atlas);
  const dismissedCount = findings.filter((finding) => finding.dismissed).length;
  const lanes = buildLedger(index.nodes, findings, filter, showDismissed);
  const atFirst = lanesOpenAtFirst(lanes, findings.length - dismissedCount);
  const isOpen = (lane: LedgerLane) => chosen[lane.id] ?? atFirst.has(lane.id);
  // Acting on a row changes which lanes start open. Holding them as they stand keeps every other
  // row where it is, and the way back from Details leads to the same view.
  const keepLanes = () =>
    setLedgerLanes(
      Object.fromEntries(
        lanes.filter((lane) => lane.items.length > 0).map((lane) => [lane.id, isOpen(lane)]),
      ),
    );
  const layoutKey = lanes
    .flatMap((lane) => [
      lane.id,
      ...lane.items.flatMap(({ node, open, dismissed }) => [
        node.id,
        ...[...open, ...dismissed].map((finding) => finding.id),
      ]),
    ])
    .join("|");
  if (lanes.length === 0) return null;
  return (
    <MovingList layoutKey={layoutKey} label="Setup, by map lane" stops className="pb-5">
      {lanes.map((lane) => (
        <Lane key={lane.id} index={index} lane={lane} open={isOpen(lane)} keepLanes={keepLanes} />
      ))}
      {dismissedCount > 0 ? <DismissedSwitch count={dismissedCount} /> : null}
    </MovingList>
  );
}
