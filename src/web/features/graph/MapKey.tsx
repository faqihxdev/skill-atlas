import { Popover } from "@base-ui/react/popover";
import { Bot, Info, Wrench, type LucideIcon } from "lucide-react";
import { useRef, type ReactNode } from "react";
import {
  CircleDashed,
  EyeOff,
  FileText,
  Hand,
  LinkBroken,
  NotebookText,
  Plug,
  ScrollText,
  Sparkles,
} from "../../shared/ui/mapIcons.tsx";
import { KIND_COLOR, PROVIDER_ON_FILL_TEXT, SeverityMark } from "../../shared/ui/Marks.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { Kbd, Tip } from "../../shared/ui/Tip.tsx";
import { POPOVER_COLLISION_PADDING } from "../../shared/utils/desktop.ts";

const SHORTCUTS: readonly { label: string; keys: readonly string[] }[] = [
  { label: "Search", keys: ["Ctrl K", "/"] },
  { label: "Chat or quote", keys: ["Ctrl I", "?"] },
  { label: "Fit the whole map", keys: ["F"] },
  { label: "Step cards or findings", keys: ["[ / ]"] },
  { label: "Copy for chat", keys: ["C"] },
  { label: "Back", keys: ["Alt+←"] },
  { label: "Recall Chat prompt", keys: ["↑"] },
  { label: "Page Chat or search", keys: ["PgUp", "PgDn"] },
  { label: "Close, minimize or clear", keys: ["Esc"] },
];

function Connection() {
  const color = KIND_COLOR.skill.cssVar;
  return (
    <svg width="28" height="8" aria-hidden className="shrink-0" fill="none">
      <path d="M3,4 H25" stroke={color} strokeWidth="1.6" />
      <circle cx="3" cy="4" r="2.5" fill={color} />
      <circle cx="25" cy="4" r="2.5" fill={color} />
    </svg>
  );
}

function Shape({ className, children }: { className: string; children?: ReactNode }) {
  return (
    <span aria-hidden className={`grid h-4 w-7 shrink-0 place-items-center ${className}`}>
      {children}
    </span>
  );
}

function LensSample({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span
      aria-hidden
      className="grid size-5 place-items-center rounded-[4px] border border-control-edge text-ink-secondary"
    >
      <Icon size={12} />
    </span>
  );
}

function Row({ sample, children }: { sample: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-center gap-3 py-[2px]">
      <span className="flex w-8 shrink-0 justify-center">{sample}</span>
      <span>{children}</span>
    </li>
  );
}

function Group({
  title,
  className = "",
  children,
}: {
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section className={`mt-2 first:mt-0 ${className}`}>
      <h3 className="mb-0.5 font-display text-[0.8125rem] font-semibold text-ink-primary">
        {title}
      </h3>
      <ul className="text-[0.8125rem] text-ink-secondary">{children}</ul>
    </section>
  );
}

/**
 * Explains every shape, line and mark the map uses, drawn from the same pieces the map draws, and
 * lists the app's main shortcuts.
 */
export function MapKey() {
  const viewportRef = useRef<HTMLDivElement>(null);
  // The trigger dips as it opens, and a popup anchored to it is placed again on every frame.
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <Popover.Root>
      <span ref={anchor} className="inline-flex shrink-0">
        <Tip label="Key to the map" side="bottom">
          <Popover.Trigger
            aria-label="Key to the map"
            className="pressable inline-flex size-8 items-center justify-center rounded-md text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary"
          >
            <Info size={16} aria-hidden />
          </Popover.Trigger>
        </Tip>
      </span>
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          side="bottom"
          align="start"
          sideOffset={10}
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Popover.Popup
            initialFocus={viewportRef}
            className="overlay-popup flex max-h-(--available-height) w-[min(18rem,var(--available-width))] origin-(--transform-origin) flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-popover outline-none"
          >
            <ScrollBox
              fadeBg="surface"
              className="min-h-0 max-h-[inherit] flex-auto"
              viewportClassName="p-3 outline-none"
              viewportRef={viewportRef}
              viewportTabIndex={-1}
            >
              <Popover.Title className="mb-2 font-display text-[0.9375rem] font-semibold text-ink-primary">
                Key to the map
              </Popover.Title>
              <Group title="Nodes">
                <Row
                  sample={
                    <Shape className="rounded-full bg-ink-primary">
                      <Bot size={10} className={PROVIDER_ON_FILL_TEXT} />
                    </Shape>
                  }
                >
                  Provider
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-[2px] border border-control-edge bg-map-card">
                      <ScrollText size={10} className={KIND_COLOR.doc.text} />
                    </Shape>
                  }
                >
                  Instruction file
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-[2px] border border-control-edge bg-map-card">
                      <NotebookText size={10} className={KIND_COLOR.note.text} />
                    </Shape>
                  }
                >
                  Note
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-[5px] border border-control-edge bg-map-card">
                      <Sparkles size={10} className={KIND_COLOR.skill.text} />
                    </Shape>
                  }
                >
                  Skill that loads on its own
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-[5px] border border-control-edge bg-map-card">
                      <Hand size={10} className={KIND_COLOR.skill.text} />
                    </Shape>
                  }
                >
                  Skill that loads when you invoke it
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-full border border-control-edge bg-map-card">
                      <Plug size={10} className={KIND_COLOR.mcp.text} />
                    </Shape>
                  }
                >
                  MCP server
                </Row>
                <Row
                  sample={
                    <Shape className="rounded-[2px] border border-dotted border-control-edge bg-map-card">
                      <Wrench size={10} className={KIND_COLOR.tool.text} />
                    </Shape>
                  }
                >
                  Tool
                </Row>
              </Group>
              <Group title="Links (on hover, focus or selection)">
                <Row sample={<Connection />}>In the connected card's colour</Row>
              </Group>
              <Group title="Under a provider lens">
                <Row sample={<LensSample icon={Hand} />}>Loads only when invoked</Row>
                <Row sample={<LensSample icon={EyeOff} />}>Hidden from the model</Row>
                <Row sample={<LensSample icon={LinkBroken} />}>Not linked for that provider</Row>
                <Row sample={<LensSample icon={CircleDashed} />}>Not tracked for that provider</Row>
              </Group>
              <Group title="Marks">
                <Row sample={<SeverityMark severity="error" />}>Errors</Row>
                <Row sample={<SeverityMark severity="warning" />}>Warnings</Row>
                <Row
                  sample={
                    <span
                      aria-hidden
                      className="inline-flex items-center gap-[3px] text-[0.8125rem] text-ink-muted tabular-nums"
                    >
                      <FileText size={12} className="shrink-0" />4
                    </span>
                  }
                >
                  Files in a multi-file skill
                </Row>
              </Group>
              <Group title="Shortcuts" className="touch:hidden">
                {SHORTCUTS.map(({ label, keys }) => (
                  <li key={label} className="flex items-center justify-between gap-2 py-[1.5px]">
                    <span>{label}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {keys.map((key) => (
                        <Kbd key={key}>{key}</Kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </Group>
            </ScrollBox>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
