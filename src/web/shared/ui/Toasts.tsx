import { Toast } from "@base-ui/react/toast";
import { X } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { CapLine } from "./Marks.tsx";
import { ScrollBox } from "./ScrollBox.tsx";

const manager = Toast.createToastManager<{ undoKey?: string }>();

/** Tells the owner an action failed, with a way to try again when there is one. */
export function notifyError(title: string, description: string, retry?: () => void): void {
  let id = "";
  id = manager.add({
    title,
    description,
    type: "error",
    priority: "high",
    timeout: retry ? 0 : 8000,
    ...(retry
      ? {
          actionProps: {
            children: "Try again",
            onClick: () => {
              manager.close(id);
              retry();
            },
          },
        }
      : {}),
  });
}

interface Action {
  label: string;
  run: () => void;
  /** Optional key so a later action (e.g. manual Bring back) can retire a matching Undo toast. */
  key?: string;
}

const UNDO_WINDOW_MS = 15_000;

/** Undos kept across single-toast replacements, oldest first, so Ctrl Z steps back one at a time. */
let pendingUndos: { id: string; key: string | undefined; run: () => void; timer: number }[] = [];

function removeUndo(id: string): void {
  const entry = pendingUndos.find((item) => item.id === id);
  if (entry) window.clearTimeout(entry.timer);
  pendingUndos = pendingUndos.filter((item) => item.id !== id);
}

/** Closes any visible toast and drops any queued Ctrl Z Undo matching `key`. */
export function retireUndo(key: string): void {
  const matches = pendingUndos.filter((item) => item.key === key);
  for (const entry of matches) {
    removeUndo(entry.id);
    manager.close(entry.id);
  }
}

/** Confirms something that happened out of sight, such as a keyboard shortcut, with an optional undo. */
export function notify(title: string, action?: Action): void {
  if (action?.key) retireUndo(action.key);
  let id = "";
  const run = () => {
    manager.close(id);
    removeUndo(id);
    action?.run();
  };
  id = manager.add({
    title,
    type: "info",
    timeout: action ? 6000 : 2500,
    ...(action?.key ? { data: { undoKey: action.key } } : {}),
    ...(action
      ? {
          actionProps: {
            // Touch screens have no Ctrl key to show, and the shorter label keeps one line.
            children: (
              <span>
                {action.label}
                <span className="touch:hidden"> (Ctrl Z)</span>
              </span>
            ),
            "aria-keyshortcuts": "Control+Z",
            onClick: run,
          },
        }
      : {}),
  });
  if (action) {
    const timer = window.setTimeout(() => removeUndo(id), UNDO_WINDOW_MS);
    pendingUndos.push({ id, key: action.key, run, timer });
  }
}

/** Runs the newest Undo still queued; returns false when there is none. */
export function undoLatest(): boolean {
  const latest = pendingUndos.at(-1);
  if (!latest) return false;
  latest.run();
  return true;
}

/** Key that changes whenever the visible toast set changes, so the map can nudge focused cards clear. */
export function useVisibleToastKey(): string {
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => toast.id).join("|");
}

/** True while a non-limited, non-closing Undo toast with `key` is on screen. */
export function useHasVisibleUndo(key: string): boolean {
  const { toasts } = Toast.useToastManager<{ undoKey?: string }>();
  return toasts.some(
    (toast) => !toast.limited && toast.transitionStatus !== "ending" && toast.data?.undoKey === key,
  );
}

function ToastList({ desktopDockInPanel }: { desktopDockInPanel: boolean }) {
  const { toasts } = Toast.useToastManager();
  // Only the words scroll; the action and the close button stay in view however tall large text
  // makes them. In docked panels the action sits beside the words, so they keep its height.
  const desktopChrome = desktopDockInPanel
    ? "md:max-h-full md:rounded-none md:border-x-0 md:border-b-0 md:shadow-none"
    : "md:max-h-[min(42dvh,320px)] md:rounded-lg";
  return toasts.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      className={`toast relative flex min-h-0 w-full items-start gap-[10px] overflow-hidden border border-control-edge bg-surface-elevated p-[10px] shadow-popover data-[limited]:hidden max-md:rounded-none max-md:border-x-0 max-md:border-b-0 max-md:shadow-none ${desktopChrome}`}
    >
      <CapLine line="text-[0.84375rem] leading-snug">
        <span
          aria-hidden
          className={`block size-2 rounded-[2px] ${toast.type === "error" ? "bg-signal-error" : "bg-ink-primary"}`}
        />
      </CapLine>
      <div
        className={`flex min-h-0 min-w-0 flex-1 items-start gap-[10px] self-stretch ${
          desktopDockInPanel ? "" : "md:flex-col md:gap-2"
        }`}
      >
        <ScrollBox
          fadeBg="elevated"
          className="min-h-0 min-w-0 flex-1 self-stretch"
          viewportClassName="wrap-break-word"
          viewportTabIndex={-1}
        >
          <Toast.Title className="text-[0.84375rem] leading-snug font-medium text-ink-primary" />
          <Toast.Description className="mt-0.5 text-[0.8125rem] leading-snug text-ink-secondary" />
        </ScrollBox>
        <Toast.Action
          className={`inline-flex min-h-8 shrink-0 items-center rounded-md border border-control-edge bg-canvas px-[10px] py-1 text-left text-[0.8125rem] leading-tight font-medium text-ink pressable hover:border-ink-primary hover:text-ink-primary whitespace-nowrap empty:hidden touch:min-h-[44px] ${
            desktopDockInPanel ? "" : "md:max-w-full md:whitespace-normal"
          }`}
        />
      </div>
      <Toast.Close
        aria-label="Dismiss this message"
        className="grid size-[min(1.75rem,36px)] shrink-0 place-items-center rounded-md text-ink-muted pressable hover:bg-edge hover:text-ink-primary touch:size-[44px]"
      >
        <X size={15} aria-hidden />
      </Toast.Close>
    </Toast.Root>
  ));
}

/**
 * Docked inside the bottom of `.panel-shell` on mobile (and on tight narrow/short desktop viewports
 * where floating over the map would collide with Chat or the toolbar), and floating bottom-right
 * over the map on normal desktop screens clear of both side panels.
 */
export function ToastRegion({
  desktopMaxWidth,
  desktopRight = 16,
  desktopBottom = 56,
  desktopDockInPanel = false,
  chatResizing = false,
}: {
  desktopMaxWidth?: number;
  desktopRight?: number;
  desktopBottom?: number;
  /** Docks the toast inside the left side panel on tight narrow/short desktop viewports. */
  desktopDockInPanel?: boolean;
  /** Pauses desktop viewport repositioning transitions during pointer-drag resize of Chat. */
  chatResizing?: boolean;
}) {
  const style = {
    ...(desktopMaxWidth !== undefined
      ? { "--toast-max-w": `${Math.max(160, desktopMaxWidth)}px` }
      : {}),
    "--toast-right": `${desktopRight}px`,
    "--toast-bottom": `${desktopBottom}px`,
  } as CSSProperties;
  return (
    <Toast.Viewport
      data-toast-viewport
      data-desktop-docked={desktopDockInPanel ? "true" : undefined}
      data-chat-resizing={chatResizing ? "true" : undefined}
      style={style}
      className={`flex flex-col gap-2 outline-none max-md:static max-md:z-20 max-md:max-h-[min(36%,180px)] max-md:[@media(max-height:499px)]:max-h-[min(36%,110px)] max-md:w-full max-md:shrink-0 ${
        desktopDockInPanel
          ? "md:static md:z-20 md:max-h-[min(36%,140px)] md:w-full md:shrink-0"
          : "md:fixed md:right-(--toast-right,1rem) md:bottom-(--toast-bottom,3.5rem) md:z-[35] md:w-[min(360px,var(--toast-max-w,calc(100vw-32px)))]"
      }`}
    >
      <ToastList desktopDockInPanel={desktopDockInPanel} />
    </Toast.Viewport>
  );
}

export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    <Toast.Provider toastManager={manager} limit={1}>
      {children}
    </Toast.Provider>
  );
}
