/**
 * The desktop app's window bridge. Its Rust shell defines `window.__SKILL_ATLAS_DESKTOP__` before
 * any page script runs; in a browser it is absent, so every desktop feature stays off there.
 */
export interface DesktopState {
  /** True when the desktop app started and stops the local server; false when attached to another. */
  readonly ownsServer: boolean;
  /** False when a previous switch stopped the old server before a replacement could bind. */
  readonly serverRunning: boolean;
  /** Closing the window hides it to the system tray instead of exiting. */
  readonly keepInTray: boolean;
  /** The desktop app starts minimized to the tray at login. */
  readonly startAtLogin: boolean;
  /** A separate standalone CLI autostart registration is installed for this computer. */
  readonly standaloneAutostart: boolean;
}

export type ConnectableProviderId =
  | "agents"
  | "claude"
  | "codex"
  | "antigravity"
  | "opencode"
  | "cursor";

export interface ProviderSkillStatus {
  readonly id: ConnectableProviderId;
  readonly detected: boolean;
  readonly targetDir: string;
  readonly status: "connected" | "outdated" | "modified" | "not-connected";
}

interface CliPathStatus {
  readonly installed: boolean;
  readonly onPath: boolean;
  readonly commandPath: string;
}

export interface AgentConnections {
  readonly cli: CliPathStatus;
  readonly providers: readonly ProviderSkillStatus[];
}

interface UpdateInfo {
  readonly version: string;
  readonly notes: string | null;
  readonly pubDate: string | null;
}

export interface UpdateStatus {
  readonly configured: boolean;
  readonly currentVersion: string;
  readonly available: UpdateInfo | null;
}

export interface DesktopBridge {
  readonly platform: "windows" | "macos" | "linux";
  /** The local server's address, which a browser can open at the same time. */
  readonly url: string;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  isMaximized(): Promise<boolean>;
  close(): Promise<void>;
  startDragging(): Promise<void>;
  openInBrowser(): Promise<void>;
  pickFolder(): Promise<string | null>;
  desktopState(): Promise<DesktopState>;
  setKeepInTray(enabled: boolean): Promise<DesktopState>;
  setStartAtLogin(enabled: boolean): Promise<DesktopState>;
  switchToTrayOwner(): Promise<DesktopState>;
  startLocalServer(): Promise<DesktopState>;
  agentConnections(): Promise<AgentConnections>;
  connectAgent(provider: ConnectableProviderId | "all", force?: boolean): Promise<AgentConnections>;
  disconnectAgent(provider: ConnectableProviderId): Promise<AgentConnections>;
  setCliInPath(enabled: boolean): Promise<AgentConnections>;
  checkForUpdate?(): Promise<UpdateStatus>;
  installUpdate?(): Promise<void>;
}

declare global {
  interface Window {
    __SKILL_ATLAS_DESKTOP__?: DesktopBridge;
  }
}

/** Width of DesktopChrome's frameless Windows/Linux caption overlay (40px grip + 3 × 44px buttons). */
export const DESKTOP_CONTROLS_WIDTH_PX = 172;

export const desktop: DesktopBridge | null =
  typeof window === "undefined" ? null : (window.__SKILL_ATLAS_DESKTOP__ ?? null);
