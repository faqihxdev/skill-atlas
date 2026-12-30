import type { MouseEvent, ReactNode } from "react";
import { reportError } from "../shared/api/report.ts";
import { useDesktopMaximized } from "../shared/hooks/useDesktopMaximized.ts";
import { desktop, type DesktopBridge } from "../shared/utils/desktop.ts";

function run(action: () => Promise<unknown>): void {
  action().catch((error: unknown) => reportError("desktop-window", error));
}

/** 10 px caption glyphs drawn on whole pixels, so they stay as thin as the system's own. */
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
      shapeRendering="crispEdges"
    >
      {children}
    </svg>
  );
}

const BUTTON =
  "grid h-[32px] w-[44px] place-items-center text-ink-secondary transition-colors duration-(--dur-fast) hover:bg-surface-elevated hover:text-ink-primary focus-visible:bg-surface-elevated focus-visible:text-ink-primary focus-visible:outline-none";

function Controls({ bridge }: { bridge: DesktopBridge }) {
  const maximized = useDesktopMaximized();
  // A double press maximizes, as on a native title bar; a single press moves the window.
  const onGripDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    run(event.detail >= 2 ? bridge.toggleMaximize : bridge.startDragging);
  };

  return (
    <div
      data-desktop-chrome=""
      className="fixed top-0 right-0 z-[60] flex h-[32px] items-stretch overflow-hidden rounded-bl-lg border-b border-l border-hairline bg-canvas select-none"
    >
      <div
        aria-hidden="true"
        title="Drag to move. Double-click to maximize."
        className="group grid w-[40px] cursor-default place-items-center"
        onMouseDown={onGripDown}
      >
        <span className="grid grid-cols-3 gap-[3px] opacity-60 transition-opacity duration-(--dur-fast) group-hover:opacity-100">
          {Array.from({ length: 6 }, (_, dot) => (
            <span key={dot} className="size-[2px] rounded-full bg-ink-muted" />
          ))}
        </span>
      </div>
      <button
        type="button"
        aria-label="Minimize"
        title="Minimize"
        className={`pressable ${BUTTON}`}
        onClick={() => run(bridge.minimize)}
      >
        <Glyph>
          <path d="M0 5.5h10" />
        </Glyph>
      </button>
      <button
        type="button"
        aria-label={maximized ? "Restore" : "Maximize"}
        title={maximized ? "Restore" : "Maximize"}
        className={`pressable ${BUTTON}`}
        onClick={() => run(bridge.toggleMaximize)}
      >
        <Glyph>
          {maximized ? (
            <path d="M0.5 2.5h7v7h-7zM2.5 2.5v-2h7v7h-2" />
          ) : (
            <rect x="0.5" y="0.5" width="9" height="9" />
          )}
        </Glyph>
      </button>
      <button
        type="button"
        aria-label="Close"
        title="Close"
        className={`pressable ${BUTTON} hover:bg-signal-error hover:text-white focus-visible:bg-signal-error focus-visible:text-white`}
        onClick={() => run(bridge.close)}
      >
        <Glyph>
          <path d="M0.5 0.5l9 9M9.5 0.5l-9 9" shapeRendering="geometricPrecision" />
        </Glyph>
      </button>
    </div>
  );
}

/** macOS draws its own buttons over the window; the page leaves a strip for them to move it by. */
function MacStrip({ bridge }: { bridge: DesktopBridge }) {
  const onDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    run(event.detail >= 2 ? bridge.toggleMaximize : bridge.startDragging);
  };
  return (
    <div
      data-desktop-chrome=""
      aria-hidden="true"
      className="fixed inset-x-0 top-0 z-[60] h-7 select-none"
      onMouseDown={onDown}
    />
  );
}

/** The frameless desktop window's controls. In a browser it renders nothing. */
export function DesktopChrome() {
  if (desktop === null) return null;
  return desktop.platform === "macos" ? (
    <MacStrip bridge={desktop} />
  ) : (
    <Controls bridge={desktop} />
  );
}
