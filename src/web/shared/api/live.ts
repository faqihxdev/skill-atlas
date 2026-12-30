import { useSyncExternalStore } from "react";
import { useWorkspace, workspaceQuery } from "../state/workspace.ts";
import { invalidateAll, queryClient } from "./queries.ts";
import { reportError } from "./report.ts";

/** "connecting" until the stream first opens; "lost" only after it fails or takes too long. */
type LivePhase = "connecting" | "live" | "lost";

interface LiveState {
  phase: LivePhase;
}

const CONNECT_GRACE_MS = 3000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 10_000;

/** The built files this page started from. Empty in development, where Vite updates the page. */
const BUILD = [...document.querySelectorAll('script[src^="/assets/"], link[href^="/assets/"]')].map(
  (element) => element.getAttribute("src") ?? element.getAttribute("href") ?? "",
);

let state: LiveState = { phase: "connecting" };
const listeners = new Set<() => void>();
let started = false;
let wasConnected = false;
let currentSource: EventSource | null = null;
let reconnectTimer: number | null = null;
let reconnectAttempts = 0;
/** The stream was reopened for another workspace, whose map is already on its way. */
let switchedWorkspace = false;

function update(next: Partial<LiveState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

/** A restart may have brought a new version; the page then reloads to run it. */
async function reloadIfReplaced(): Promise<void> {
  if (BUILD.length === 0) return;
  const response = await fetch("/", { cache: "no-store" });
  if (!response.ok) throw new Error(`The page answered ${response.status}`);
  const html = await response.text();
  if (BUILD.some((file) => !html.includes(`"${file}"`))) window.location.reload();
}

function clearReconnectTimer(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(): void {
  clearReconnectTimer();
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function connect(): void {
  clearReconnectTimer();
  currentSource?.close();
  const source = new EventSource(`/api/events${workspaceQuery()}`);
  currentSource = source;
  source.addEventListener("ready", () => {
    if (currentSource !== source) return;
    reconnectAttempts = 0;
    // After a reconnect the page may have missed changes, so everything is refetched.
    // A first load that failed also gets another try as soon as the server answers.
    // While the first load waits between retries its status is still "pending", so look for data.
    const failed = queryClient.getQueryData(["atlas"]) === undefined;
    // A failed first load may be waiting out a retry delay; reset starts it again right away.
    if (failed) void queryClient.resetQueries({ queryKey: ["atlas"] });
    else if (switchedWorkspace) switchedWorkspace = false;
    else if (wasConnected) {
      invalidateAll();
      void reloadIfReplaced().catch((error: unknown) => reportError("check-version", error));
    }
    wasConnected = true;
    update({ phase: "live" });
  });
  source.addEventListener("changed", () => {
    if (currentSource !== source) return;
    invalidateAll();
  });
  source.addEventListener("error", () => {
    if (currentSource !== source) return;
    update({ phase: "lost" });
    // Non-200 HTTP errors (such as 503) leave EventSource permanently CLOSED; recreate it with bounded backoff.
    if (source.readyState === EventSource.CLOSED) {
      source.close();
      currentSource = null;
      scheduleReconnect();
    }
  });
}

/** Opens the event stream once. Reconnects with bounded backoff when the browser closes it. */
export function startLive(): void {
  if (started) return;
  started = true;
  connect();
  window.setTimeout(() => {
    if (state.phase === "connecting") update({ phase: "lost" });
  }, CONNECT_GRACE_MS);
}

/** Immediately recreates a closed event stream, leaving browser-managed reconnects alone while connecting. */
export function reconnectLive(): void {
  if (!started) {
    startLive();
    return;
  }
  if (state.phase !== "lost") return;
  if (currentSource && currentSource.readyState !== EventSource.CLOSED) return;
  reconnectAttempts = 0;
  connect();
}

useWorkspace.subscribe((next, previous) => {
  if (!started || next.active === previous.active) return;
  switchedWorkspace = true;
  reconnectAttempts = 0;
  connect();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLive(): LiveState {
  return useSyncExternalStore(subscribe, () => state);
}
