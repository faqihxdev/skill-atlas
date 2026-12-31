import type { Node, NodeProps } from "@xyflow/react";
import { ChevronRight } from "lucide-react";
import type { CSSProperties } from "react";
import { useUi } from "../../shared/state/ui.ts";
import { KIND_COLOR, SeverityMark } from "../../shared/ui/Marks.tsx";
import { plural } from "../../shared/utils/format.ts";
import type { SkillGroup } from "../../shared/utils/skillGroups.ts";
import { fadeOf } from "./fade.ts";
import {
  clearHover,
  endsHoverHold,
  isGhostHover,
  leaveHover,
  lightHover,
  suppressCardHover,
} from "./hoverGuard.ts";
import { GROUP_HEAD } from "./layout.ts";

interface FrameData extends Record<string, unknown> {
  group: SkillGroup;
  /** Folded to its header, which then stands in for every skill inside. */
  folded: boolean;
  w: number;
  h: number;
  dim: boolean;
  /** Folded, and at the other end of a lit link. */
  connected: boolean;
  /** Folded while it holds the selected skill. */
  selected: boolean;
  /** Previewed via Chat or Inspector hover/focus (directly or via a member skill when folded). */
  preview: boolean;
  /** Open error and warning counts inside; shown only while folded, as the cards show their own. */
  errorCount: number;
  warningCount: number;
  enter: boolean;
  /** The map's single Tab stop. */
  tabbable: boolean;
  /** Moves focus to the next card or group for an arrow key; returns whether it did. */
  onArrow: (from: string, key: string) => boolean;
  /** Pans the map when keyboard focus lands on the header outside the viewport. */
  onFocusElement: (element: HTMLElement) => void;
}

export type FrameNode = Node<FrameData, "frame">;

/**
 * A group of skills on the map: a quiet frame with its name, or, folded, a single bar that links
 * attach to in place of the cards inside. Only the header responds to clicks and hover, while
 * dragging anywhere on the frame or header pans the map like empty canvas.
 */
export function GroupFrame({ data }: NodeProps<FrameNode>) {
  const { group, folded } = data;
  const toggleGroup = useUi((state) => state.toggleGroup);
  const setCardFocus = useUi((state) => state.setCardFocus);
  const showProblems = folded && (data.errorCount > 0 || data.warningCount > 0);
  const label = [
    `Group: ${group.name}`,
    plural(group.ids.length, "skill"),
    showProblems && data.errorCount > 0 ? plural(data.errorCount, "error") : null,
    showProblems && data.warningCount > 0 ? plural(data.warningCount, "warning") : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <div
      className={data.enter ? "atlas-card-wrap" : undefined}
      style={{ "--lane": 1, "--row": 0 } as CSSProperties}
    >
      <div
        className="group-frame"
        data-folded={folded}
        data-dim={data.dim}
        data-connected={data.connected}
        data-fade={fadeOf(data)}
        data-selected={data.selected}
        data-preview={data.preview}
        style={
          {
            width: data.w,
            height: data.h,
            "--card-kind": KIND_COLOR.skill.cssVar,
          } as CSSProperties
        }
      >
        <button
          type="button"
          data-group-toggle={group.id}
          tabIndex={data.tabbable ? 0 : -1}
          aria-expanded={!folded}
          aria-label={label}
          title={folded ? `Show the skills in ${group.name}` : `Fold ${group.name}`}
          className="group-head pointer-events-auto flex w-full items-center gap-[8px] px-[12px] text-left font-display whitespace-nowrap"
          style={{ height: GROUP_HEAD }}
          onClick={(event) => {
            // After a click the pointer only happens to rest here, so the links wait until it moves.
            // A keyboard fold keeps its focus on the bar, which stands for the skills inside.
            suppressCardHover();
            toggleGroup(group.id);
            if (!folded && event.detail === 0) lightHover(group.id);
            else clearHover();
          }}
          onPointerEnter={(event) => {
            if (folded && !isGhostHover(event.clientX, event.clientY)) lightHover(group.id);
          }}
          onPointerMove={(event) => {
            if (folded && endsHoverHold(event.clientX, event.clientY)) lightHover(group.id);
          }}
          onPointerLeave={() => leaveHover(group.id)}
          onFocus={(event) => {
            setCardFocus(group.id);
            if (folded && event.currentTarget.matches(":focus-visible")) lightHover(group.id);
            data.onFocusElement(event.currentTarget);
          }}
          onBlur={() => clearHover(group.id)}
          onKeyDown={(event) => {
            if (data.onArrow(group.id, event.key)) event.preventDefault();
          }}
        >
          <ChevronRight
            size={16}
            aria-hidden
            className={`group-chevron shrink-0 ${folded ? "" : "rotate-90"}`}
          />
          <span className="flex min-w-0 items-baseline gap-[6px]">
            <span className="group-name cap-box min-w-0 overflow-clip text-[15px] leading-[1.2] font-semibold text-ellipsis whitespace-nowrap">
              {group.name}
            </span>
            <span className="group-count cap-box shrink-0 text-[13px] leading-[1.2] font-medium tabular-nums">
              ({group.ids.length})
            </span>
          </span>
          {showProblems ? (
            <span className="group-problems ml-auto flex shrink-0 items-center gap-[6px] text-[13px] font-medium tabular-nums">
              {data.errorCount > 0 ? (
                <span className="flex items-center gap-[4px]">
                  <SeverityMark severity="error" />
                  <span className="cap-box">{data.errorCount}</span>
                </span>
              ) : null}
              {data.warningCount > 0 ? (
                <span className="flex items-center gap-[4px]">
                  <SeverityMark severity="warning" />
                  <span className="cap-box">{data.warningCount}</span>
                </span>
              ) : null}
            </span>
          ) : null}
        </button>
      </div>
    </div>
  );
}
