// Runs before every page script in the desktop window. The web UI draws its own window controls
// only when this object exists, so a normal browser never shows them.
(() => {
  const label = "main";
  const invoke = (command, args) => window.__TAURI_INTERNALS__.invoke(command, args);
  Object.defineProperty(window, "__SKILL_ATLAS_DESKTOP__", {
    configurable: false,
    writable: false,
    value: Object.freeze({
      platform: "__PLATFORM__",
      get url() {
        return location.origin;
      },
      minimize: () => invoke("plugin:window|minimize", { label }),
      toggleMaximize: () => invoke("plugin:window|toggle_maximize", { label }),
      isMaximized: () => invoke("plugin:window|is_maximized", { label }),
      close: () => invoke("plugin:window|close", { label }),
      startDragging: () => invoke("plugin:window|start_dragging", { label }),
      openInBrowser: () => invoke("plugin:opener|open_url", { url: `${location.origin}/` }),
      pickFolder: () =>
        invoke("plugin:dialog|open", { options: { directory: true, multiple: false } }),
      desktopState: () => invoke("desktop_state"),
      setKeepInTray: (enabled) => invoke("set_keep_in_tray", { enabled }),
      setStartAtLogin: (enabled) => invoke("set_start_at_login", { enabled }),
      switchToTrayOwner: () => invoke("switch_to_tray_owner"),
      startLocalServer: () => invoke("start_local_server"),
      agentConnections: () => invoke("agent_connections"),
      connectAgent: (provider, force) =>
        invoke("connect_agent", { provider, force: Boolean(force) }),
      disconnectAgent: (provider) => invoke("disconnect_agent", { provider }),
      setCliInPath: (enabled) => invoke("set_cli_in_path", { enabled }),
      checkForUpdate: () => invoke("check_for_update"),
      installUpdate: () => invoke("install_update"),
    }),
  });
})();
