import { Tooltip } from "@base-ui/react/tooltip";
import { QueryClientProvider } from "@tanstack/react-query";
import { Component, type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { startLive } from "../shared/api/live.ts";
import { queryClient } from "../shared/api/queries.ts";
import { reportError, reportUnhandledErrors } from "../shared/api/report.ts";
import "../shared/styles.css";
import { ToastProvider } from "../shared/ui/Toasts.tsx";
import { desktop } from "../shared/utils/desktop.ts";
import { App } from "./App.tsx";
import { DesktopChrome } from "./DesktopChrome.tsx";

class RootErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown) {
    reportError("render", error);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="grid h-full place-items-center px-6">
        <div className="max-w-md">
          <h1 className="font-display text-xl font-semibold text-ink-primary">
            The page stopped working
          </h1>
          <p className="mt-2 text-ink-secondary">
            Reload to start again. Your dismissed findings are saved.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="pressable mt-4 inline-flex h-9 items-center rounded-md bg-ink-primary px-4 text-sm font-medium text-canvas touch:h-[44px]"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}

reportUnhandledErrors();
startLive();
// Lets the stylesheet make room for the desktop window's controls; absent in a browser.
if (desktop) document.documentElement.dataset["desktop"] = desktop.platform;

const rootElement = document.getElementById("root");
if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <RootErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <Tooltip.Provider delay={350}>
            <ToastProvider>
              <App />
            </ToastProvider>
          </Tooltip.Provider>
        </QueryClientProvider>
      </RootErrorBoundary>
      {/* Outside the boundary, so a frameless window can still be moved and closed after a crash. */}
      <DesktopChrome />
    </StrictMode>,
  );
}
