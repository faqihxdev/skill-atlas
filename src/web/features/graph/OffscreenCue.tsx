import { useViewportStore, type Viewport } from "@xyflow/react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  FolderOpen,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { useOnChange } from "../../shared/hooks/useOnChange.ts";
import { usePresence } from "../../shared/hooks/usePresence.ts";
import { useTimers } from "../../shared/hooks/useTimers.ts";
import { useUi } from "../../shared/state/ui.ts";
import { NodeIcon } from "../../shared/ui/Marks.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { DUR_FAST, DUR_SLOW } from "../../shared/utils/motion.ts";
import { mapPlan } from "./focusOrder.ts";
import { whenPointerMoves } from "./hoverGuard.ts";
import { CUE_HEIGHT, cueSpot, type CueSide, type MapRoom, type PaneBox } from "./offscreen.ts";

/** How long the cue waits for the pointer to come over from the link that raised it. */
const LINGER_MS = 5 * DUR_SLOW;

const ARROW: Record<CueSide, LucideIcon> = {
  left: ArrowLeft,
  right: ArrowRight,
  top: ArrowUp,
  bottom: ArrowDown,
};

const ALIGN: Record<CueSide, string> = {
  left: "items-center justify-start",
  right: "items-center justify-end",
  top: "items-start justify-center",
  bottom: "items-end justify-center",
};

/**
 * Points from the edge of the map to previewed cards that are out of sight, where dimming the cards
 * in sight would light up nothing. The camera moves only when it is clicked, and the cards it brings
 * in stay lit until the pointer moves on.
 */
export function OffscreenCue({
  index,
  away,
  boxesOf,
  roomAt,
  onReveal,
}: {
  index: AtlasIndex;
  /** Everything the current preview names is out of sight. */
  away: boolean;
  /** Where what a preview names sits on the map at a view. */
  boxesOf: (nodeIds: readonly string[], view: Viewport) => PaneBox[];
  roomAt: (width: number, height: number) => MapRoom;
  onReveal: (nodeIds: readonly string[]) => void;
}) {
  const preview = useUi((state) => state.mapPreview);
  const setMapPreview = useUi((state) => state.setMapPreview);
  const clearMapPreview = useUi((state) => state.clearMapPreview);
  const timers = useTimers();

  const live = away ? preview : null;
  const [raised, setRaised] = useState(live);
  if (live !== null && live !== raised) setRaised(live);

  const [held, setHeld] = useState(false);
  const hold = () => {
    timers.clear("linger");
    setHeld(true);
  };
  const letGo = () => timers.schedule("linger", () => setHeld(false), LINGER_MS);
  useOnChange(live, (next) => (next === null ? letGo() : hold()));

  const shown = live ?? (held && preview === null ? raised : null);
  const transform = useViewportStore((state) => (shown === null ? null : state.transform));
  const width = useViewportStore((state) => state.width);
  const height = useViewportStore((state) => state.height);
  const spot =
    shown === null || transform === null
      ? null
      : cueSpot(
          boxesOf(shown.nodeIds, { x: transform[0], y: transform[1], zoom: transform[2] }),
          roomAt(width, height),
        );
  const [last, setLast] = useState(spot);
  if (
    spot !== null &&
    (last === null ||
      spot.side !== last.side ||
      spot.left !== last.left ||
      spot.top !== last.top ||
      spot.width !== last.width)
  ) {
    setLast(spot);
  }

  const { mounted, phase } = usePresence(spot !== null, DUR_FAST);
  const at = spot ?? last;
  if (!mounted || at === null || raised === null) return null;

  const { groups } = mapPlan(index).lane;
  const named = raised.nodeIds.flatMap((id) => {
    const node = index.nodes.get(id);
    const name = node?.name ?? groups.find((group) => group.id === id)?.name;
    return name === undefined ? [] : [{ node, name }];
  });
  const [first] = named;
  if (!first) return null;
  const only = named.length === 1 ? first : null;
  const label = only ? only.name : `${named.length} off screen`;
  const Arrow = ARROW[at.side];
  const arrow = <Arrow size={14} aria-hidden className="shrink-0 text-ink-muted" />;

  return (
    <div
      key={at.side}
      data-offscreen-cue={at.side}
      data-phase={phase}
      inert={phase === "closing" || undefined}
      className={`offscreen-cue content-fade pointer-events-none absolute top-0 left-0 z-10 flex ${ALIGN[at.side]}`}
      style={{ translate: `${at.left}px ${at.top}px`, width: at.width, height: CUE_HEIGHT }}
    >
      <button
        type="button"
        // The link that raised it does the same from the keyboard, so it takes no Tab stop, and a
        // click on it leaves focus where it was.
        tabIndex={-1}
        aria-label={only ? `Show ${only.name} on the map` : `${label}. Show them on the map`}
        className={`pressable inline-flex h-[32px] max-w-full items-center gap-[6px] rounded-lg border border-edge bg-surface/95 px-[10px] text-[13px] leading-none font-medium text-ink-primary shadow-popover backdrop-blur hover:bg-surface-elevated touch:h-[44px] ${
          phase === "closing" ? "" : "pointer-events-auto"
        }`}
        onPointerEnter={hold}
        onPointerLeave={letGo}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setMapPreview(raised.nodeIds, raised.source);
          onReveal(raised.nodeIds);
          whenPointerMoves(() => clearMapPreview(raised.source, raised.nodeIds));
        }}
      >
        {at.side === "left" ? arrow : null}
        {only?.node ? (
          <NodeIcon node={only.node} size={13} className="shrink-0" />
        ) : only ? (
          <FolderOpen size={13} aria-hidden className="shrink-0 text-ink-secondary" />
        ) : null}
        <span className="cap-box min-w-0 truncate tabular-nums">{label}</span>
        {at.side === "left" ? null : arrow}
      </button>
    </div>
  );
}
