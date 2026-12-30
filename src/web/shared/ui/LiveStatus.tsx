import { Popover } from "@base-ui/react/popover";
import { RefreshCw, Settings2 } from "lucide-react";
import { useRef, useState } from "react";
import { reconnectLive, useLive } from "../api/live.ts";
import { queryClient, UPDATE_STATUS_KEY, useRescanMutation } from "../api/queries.ts";
import { useOnChange } from "../hooks/useOnChange.ts";
import { useTimers } from "../hooks/useTimers.ts";
import { useUi } from "../state/ui.ts";
import { GLOBAL_WORKSPACE, useWorkspace } from "../state/workspace.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import {
  desktop,
  POPOVER_COLLISION_PADDING,
  type DesktopState,
  type UpdateStatus,
} from "../utils/desktop.ts";
import { formatDate, formatRelative } from "../utils/format.ts";
import { prefersReducedMotion } from "../utils/motion.ts";
import { Button } from "./Button.tsx";
import { Tip } from "./Tip.tsx";

/** A scan stays visibly under way this long, so one that finishes within a frame still registers. */
const MIN_SCAN_MS = 450;
/** How long "Scanned just now" stays announced and shown in the tooltip after a manual scan. */
const CONFIRM_MS = 1600;

type LiveTone = "live" | "connecting" | "stale" | "lost";

interface LiveStatusInfo {
  phase: "connecting" | "live" | "lost";
  tone: LiveTone;
  status: "Live" | "Connecting" | "Reconnecting" | "Out of date";
  tip: string;
  detail: string;
  pending: boolean;
  /** True for a moment after a manual scan finishes. */
  confirmed: boolean;
  rescan: () => void;
}

function useLiveStatus(index: AtlasIndex, stale: boolean): LiveStatusInfo {
  const live = useLive();
  const rescan = useRescanMutation();
  const [scanning, setScanning] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const timers = useTimers();
  const pending = scanning || rescan.isPending;
  const scannedAt = index.atlas.generatedAt;
  const status =
    live.phase === "lost"
      ? "Reconnecting"
      : live.phase === "connecting"
        ? "Connecting"
        : stale
          ? "Out of date"
          : "Live";
  const detail =
    live.phase === "lost"
      ? "Lost connection to the local server. Retrying automatically."
      : live.phase === "connecting"
        ? "Connecting to the local server for live updates."
        : stale
          ? `Last refresh failed. Showing scan from ${formatDate(scannedAt)}.`
          : `Watching your folders. Last scanned ${formatRelative(scannedAt)}.`;
  const tip =
    live.phase === "lost"
      ? "Lost connection to the local server. Click for status and reconnect."
      : live.phase === "connecting"
        ? "Connecting to the local server."
        : stale
          ? `Out of date (last scan ${formatDate(scannedAt)}). Click for status.`
          : `Live · scanned ${formatRelative(scannedAt)}. Click for status and rescan.`;
  const tone: LiveTone =
    live.phase === "lost"
      ? "lost"
      : live.phase === "connecting"
        ? "connecting"
        : stale
          ? "stale"
          : "live";
  return {
    phase: live.phase,
    tone,
    status,
    tip,
    detail,
    pending,
    confirmed: confirmed && !pending && tone === "live",
    rescan: () => {
      reconnectLive();
      if (pending) return;
      const started = performance.now();
      timers.clear("pending");
      timers.clear("confirm");
      setScanning(true);
      setConfirmed(false);
      rescan.mutate(undefined, {
        onSettled: (_data, error) => {
          const wait = Math.max(0, MIN_SCAN_MS - (performance.now() - started));
          timers.schedule(
            "pending",
            () => {
              setScanning(false);
              if (error) return;
              setConfirmed(true);
              timers.schedule("confirm", () => setConfirmed(false), CONFIRM_MS);
            },
            wait,
          );
        },
      });
    },
  };
}

/** Grey dot while connecting, amber diamond when out of date, red square when lost. */
function LiveMark({ tone }: { tone: Exclude<LiveTone, "live"> }) {
  const appearance =
    tone === "lost"
      ? "rounded-[2px] bg-signal-error"
      : tone === "stale"
        ? "rotate-45 rounded-[1px] bg-signal-warning"
        : "rounded-full bg-control-edge";
  return <span className={`h-[8px] w-[8px] shrink-0 ${appearance}`} aria-hidden />;
}

function liveToneText(tone: LiveTone): string {
  return tone === "lost"
    ? "text-signal-error"
    : tone === "stale"
      ? "text-signal-warning"
      : "text-ink-secondary";
}

function describeDesktopOwnership(state: DesktopState): string {
  if (!state.serverRunning) return "Local server is stopped.";
  if (!state.ownsServer) {
    return state.standaloneAutostart
      ? "Connected to a separate login task. Closing this window leaves that server running."
      : "Connected to a server started outside this app. Closing this window leaves it running.";
  }
  if (state.keepInTray) {
    return state.startAtLogin
      ? "Running in tray and set to start at login. Closing the window hides it; use tray Quit to stop."
      : "Running in tray. Closing the window hides it; use tray Quit to stop.";
  }
  return "Closing the window stops Skill Atlas.";
}

const SPIN_ID = "rescan-spin";
const REST_DEG = 180;
const MIN_STOP_DEG = 90;
const STOP_EASING = "cubic-bezier(0.5, 1, 0.89, 1)";

function drawnAngle(element: SVGSVGElement): number {
  const parsed = Number.parseFloat(getComputedStyle(element).rotate);
  return Number.isFinite(parsed) ? parsed : 0;
}

function useSpin(pending: boolean) {
  const icon = useRef<SVGSVGElement | null>(null);
  const bindIcon = (element: SVGSVGElement | null) => {
    icon.current = element;
    if (!element) return undefined;
    return () => {
      for (const animation of element.getAnimations()) {
        if (animation.id === SPIN_ID) animation.cancel();
      }
    };
  };
  useOnChange(pending, (now) => {
    const element = icon.current;
    if (!element) return;
    const running = element.getAnimations().find((animation) => animation.id === SPIN_ID);
    if (!now && !running) return;
    if (now && prefersReducedMotion()) return;
    const angle = drawnAngle(element);
    running?.cancel();
    const start = (animation: Animation) => {
      animation.startTime = document.timeline.currentTime;
    };
    if (now) {
      start(
        element.animate([{ rotate: `${angle}deg` }, { rotate: `${angle + 360}deg` }], {
          duration: MIN_SCAN_MS,
          iterations: Number.POSITIVE_INFINITY,
          id: SPIN_ID,
        }),
      );
      return;
    }
    const stop = Math.ceil((angle + MIN_STOP_DEG) / REST_DEG) * REST_DEG;
    const distance = stop - angle;
    const end = ((stop % 360) + 360) % 360;
    start(
      element.animate([{ rotate: `${end - distance}deg` }, { rotate: `${end}deg` }], {
        duration: (2 * distance * MIN_SCAN_MS) / 360,
        easing: STOP_EASING,
        id: SPIN_ID,
      }),
    );
  });
  return bindIcon;
}

export function LiveStatusButton({ index, stale }: { index: AtlasIndex; stale: boolean }) {
  const live = useLiveStatus(index, stale);
  const bindIcon = useSpin(live.pending);
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [desktopState, setDesktopState] = useState<DesktopState | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const activeWorkspace = useWorkspace((state) => state.active);
  const workspaceLabel =
    activeWorkspace === GLOBAL_WORKSPACE
      ? "Global (shared setup)"
      : (index.atlas.workspaces?.find((item) => item.id === activeWorkspace)?.name ??
        activeWorkspace);
  const showStatus = live.tone !== "live";
  // Only treat the server as stopped when desktop liveness confirms `serverRunning === false`.
  // A transient `/api/events` drop against a healthy server keeps Reconnect & scan as primary.
  const serverConfirmedStopped = desktop !== null && desktopState?.serverRunning === false;
  const offerSecondaryRestart = desktop !== null && desktopState === null && live.phase === "lost";

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) setRestartError(null);
    if (next && desktop) {
      void desktop
        .desktopState()
        .then((state) => setDesktopState(state))
        .catch(() => setDesktopState(null));
      const cachedUpdate = queryClient.getQueryData<UpdateStatus>(UPDATE_STATUS_KEY);
      if (cachedUpdate !== undefined) {
        setUpdateAvailable(cachedUpdate.available?.version ?? null);
      } else if (desktop.checkForUpdate) {
        void desktop
          .checkForUpdate()
          .then((status) => {
            if (
              status &&
              typeof status.configured === "boolean" &&
              typeof status.currentVersion === "string"
            ) {
              queryClient.setQueryData(UPDATE_STATUS_KEY, status);
              setUpdateAvailable(
                typeof status.available?.version === "string" ? status.available.version : null,
              );
            }
          })
          .catch(() => undefined);
      }
    }
  };

  const startLocalServer = () => {
    if (!desktop || restarting) return;
    setRestarting(true);
    setRestartError(null);
    void desktop
      .startLocalServer()
      .then((nextState) => {
        setDesktopState(nextState);
        live.rescan();
      })
      .catch((cause: unknown) => {
        setRestartError(
          typeof cause === "string" && cause.trim() !== ""
            ? cause.trim()
            : cause instanceof Error && cause.message.trim() !== ""
              ? cause.message.trim()
              : "Could not start the local server.",
        );
      })
      .finally(() => setRestarting(false));
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <span ref={anchor} className="inline-flex shrink-0">
        <Tip label={live.confirmed ? "Scanned just now" : live.tip} side="bottom">
          <Popover.Trigger
            {...(showStatus ? { "data-wide-control": "" } : {})}
            data-live-status
            aria-label={
              live.pending ? `${live.status}. Scanning` : `${live.status}. Status and scan`
            }
            className={`group pressable flex shrink-0 items-center justify-center rounded-md hover:bg-surface-elevated hover:text-ink-primary aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary ${
              showStatus ? "gap-[6px] px-[8px] text-[13px] leading-none" : ""
            } ${liveToneText(live.tone)}`}
          >
            {live.tone !== "live" ? (
              <>
                <LiveMark tone={live.tone} />
                <span className="cap-box hidden whitespace-nowrap max-md:@min-[430px]/map:inline md:@min-[525px]/map:inline">
                  {live.status}
                </span>
              </>
            ) : null}
            <span className="sr-only" aria-live="polite">
              {live.confirmed ? "Scanned just now" : ""}
            </span>
            <RefreshCw
              ref={bindIcon}
              size={14}
              aria-hidden
              className={`transition-[rotate] duration-(--dur-slow) ease-out-soft ${live.pending ? "" : "group-hover:rotate-180"}`}
            />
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
            data-live-status-popover
            className="overlay-popup max-h-(--available-height) w-[min(19rem,var(--available-width))] origin-(--transform-origin) overflow-y-auto rounded-lg border border-edge bg-surface p-3 shadow-popover outline-none"
          >
            <div className="flex items-center justify-between gap-2">
              <Popover.Title className="flex items-center gap-2 font-display text-[0.875rem] font-semibold text-ink-primary">
                {live.tone === "live" ? (
                  <span className="size-[8px] rounded-full bg-ink-primary" aria-hidden />
                ) : (
                  <LiveMark tone={live.tone} />
                )}
                {live.status}
              </Popover.Title>
              <span className="text-[0.75rem] text-ink-muted">{workspaceLabel}</span>
            </div>
            <p className="mt-1.5 text-[0.8125rem] leading-snug text-ink-secondary">
              {live.confirmed ? "Scanned just now." : live.detail}
            </p>
            {desktopState ? (
              <p className="mt-2 border-t border-hairline pt-2 text-[0.78125rem] leading-snug text-ink-muted">
                {describeDesktopOwnership(desktopState)}
              </p>
            ) : null}
            {updateAvailable ? (
              <div
                data-live-update-available
                className="mt-2 flex items-center justify-between gap-2 border-t border-hairline pt-2 text-[0.78125rem]"
              >
                <span className="font-medium text-ink-primary">
                  Update available (v{updateAvailable})
                </span>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setOpen(false);
                    useUi.getState().openPreferences("desktop");
                  }}
                >
                  Review…
                </Button>
              </div>
            ) : null}
            {restartError ? (
              <p role="alert" className="mt-2 text-[0.78125rem] leading-snug text-ink-primary">
                {restartError}
              </p>
            ) : null}
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {serverConfirmedStopped ? (
                <Button variant="primary" aria-disabled={restarting} onClick={startLocalServer}>
                  {restarting ? "Starting…" : "Start local server"}
                </Button>
              ) : null}
              <Button
                variant={serverConfirmedStopped ? "secondary" : "primary"}
                aria-disabled={live.pending}
                onClick={() => {
                  live.rescan();
                }}
              >
                <RefreshCw size={13} aria-hidden />
                {live.pending
                  ? "Scanning…"
                  : live.phase === "lost"
                    ? "Reconnect & scan"
                    : "Scan again"}
              </Button>
              {offerSecondaryRestart ? (
                <Button variant="secondary" aria-disabled={restarting} onClick={startLocalServer}>
                  {restarting ? "Starting…" : "Start local server"}
                </Button>
              ) : null}
              <Button
                variant="ghost"
                data-preferences-opener
                onClick={() => {
                  setOpen(false);
                  useUi.getState().openPreferences(desktop ? "desktop" : "looks");
                }}
              >
                <Settings2 size={13} aria-hidden />
                {desktop ? "Desktop settings…" : "Folders…"}
              </Button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
