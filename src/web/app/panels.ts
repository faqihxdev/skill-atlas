import { create } from "zustand";
import type { ChatPanel } from "../features/chat/ChatPanel.tsx";
import type { Inspector } from "../features/inspector/Inspector.tsx";
import type { CommandPalette } from "../features/palette/CommandPalette.tsx";
import type { Preferences } from "../features/preferences/Preferences.tsx";
import type { SetupCard } from "../features/setup/SetupCard.tsx";
import type { WorkspaceMenu } from "../features/workspace/WorkspaceMenu.tsx";
import { queryClient } from "../shared/api/queries.ts";
import { reportError } from "../shared/api/report.ts";
import type { Atlas } from "../../shared/atlas.ts";
import { isEmptyAtlas } from "../shared/utils/atlasIndex.ts";
import { useUi } from "../shared/state/ui.ts";
import { notifyError } from "../shared/ui/Toasts.tsx";
import type { MobileSheetHeader } from "./MobileSheetHeader.tsx";

interface Panels {
  Inspector: typeof Inspector | null;
  ChatPanel: typeof ChatPanel | null;
  CommandPalette: typeof CommandPalette | null;
  MobileSheetHeader: typeof MobileSheetHeader | null;
  Preferences: typeof Preferences | null;
  SetupCard: typeof SetupCard | null;
  WorkspaceMenu: typeof WorkspaceMenu | null;
}

/**
 * The panels whose code loads apart from the map's, each null until its code is here. `lazy` in
 * `Suspense` would slow every first open: a store update shows the fallback even for code that has
 * loaded, and React then keeps it up for 300 ms.
 */
export const usePanels = create<Panels>(() => ({
  Inspector: null,
  ChatPanel: null,
  CommandPalette: null,
  MobileSheetHeader: null,
  Preferences: null,
  SetupCard: null,
  WorkspaceMenu: null,
}));

interface PanelSource {
  /** Names the panel in the notice shown when its code does not load. */
  name: string;
  load: () => Promise<void>;
  /** Selects what the owner points at or focuses just before opening it, if anything opens it. */
  openers?: string;
  /** True while the page asks for this panel. */
  wanted: () => boolean;
  /** Takes that request back when the code does not load, so the next one tries again. */
  withdraw: () => void;
  /** Loads once the map has settled. Off for what most people never open. */
  warmWhenIdle?: boolean;
}

/** The scan found nothing at all: no provider, file, server or user skill. */
function emptyMachine(): boolean {
  const nodes = queryClient.getQueryData<Atlas>(["atlas"])?.nodes;
  return nodes !== undefined && isEmptyAtlas(nodes);
}

/** True when the scan lists a project workspace whose folder is there. */
export function hasProjects(atlas: Atlas | undefined): boolean {
  return (atlas?.workspaces ?? []).some((item) => item.exists);
}

/** As long as the notice of a failed load stays up, so a failure that goes on shows one at a time. */
const TAB_BAR_RETRY_MS = 8000;
/** True from a failed load of the tab bar until the next try. */
let tabBarFailed = false;

const SOURCES: PanelSource[] = [
  {
    name: "Details",
    load: async () => {
      const { Inspector } = await import("../features/inspector/Inspector.tsx");
      usePanels.setState({ Inspector });
      // The file name's weight, which would otherwise swap in after the panel opens. It waits for
      // the code, since a font that fails while the server is down is not tried again.
      document.fonts.load('500 1em "IBM Plex Mono"').catch((error: unknown) => {
        reportError("load-font", error);
      });
    },
    openers: ".atlas-card, aside, [data-palette-input]",
    wanted: () => useUi.getState().selectedId !== null,
    withdraw: () => useUi.getState().select(null),
  },
  {
    name: "Chat",
    load: async () => {
      const { ChatPanel } = await import("../features/chat/ChatPanel.tsx");
      usePanels.setState({ ChatPanel });
    },
    openers: '[aria-keyshortcuts="Control+I"], [data-sheet-tab="chat"], [data-palette-input]',
    wanted: () => useUi.getState().chatOpen,
    withdraw: () => useUi.getState().closeChat(),
  },
  {
    name: "Search",
    load: async () => {
      const { CommandPalette } = await import("../features/palette/CommandPalette.tsx");
      usePanels.setState({ CommandPalette });
    },
    openers: '[aria-keyshortcuts="Control+K"]',
    wanted: () => useUi.getState().paletteOpen,
    withdraw: () => useUi.getState().setPaletteOpen(false),
  },
  {
    name: "Preferences",
    load: async () => {
      const { Preferences } = await import("../features/preferences/Preferences.tsx");
      usePanels.setState({ Preferences });
    },
    openers: '[aria-label^="Theme:"], [data-preferences-opener], [data-palette-input]',
    wanted: () => useUi.getState().preferencesOpen,
    withdraw: () => useUi.getState().closePreferences(),
    warmWhenIdle: true,
  },
  {
    name: "Setup",
    load: async () => {
      const { SetupCard } = await import("../features/setup/SetupCard.tsx");
      usePanels.setState({ SetupCard });
    },
    wanted: emptyMachine,
    // The card is only asked for while the scan is empty, and the next scan asks again.
    withdraw: () => undefined,
    warmWhenIdle: false,
  },
  {
    name: "The workspace menu",
    load: async () => {
      const { WorkspaceMenu } = await import("../features/workspace/WorkspaceMenu.tsx");
      usePanels.setState({ WorkspaceMenu });
    },
    wanted: () => hasProjects(queryClient.getQueryData<Atlas>(["atlas"])),
    // Asked for again by the next scan that lists a project.
    withdraw: () => undefined,
    warmWhenIdle: false,
  },
  {
    name: "The tab bar",
    load: async () => {
      const { MobileSheetHeader } = await import("./MobileSheetHeader.tsx");
      usePanels.setState({ MobileSheetHeader });
    },
    wanted: () => window.innerWidth < 768 && !tabBarFailed,
    // A narrow window always needs it, so this request comes back by itself.
    withdraw: () => {
      tabBarFailed = true;
      window.setTimeout(() => {
        tabBarFailed = false;
        loadWanted();
      }, TAB_BAR_RETRY_MS);
    },
  },
];

/** The panels whose code is not here or on its way yet. */
const unloaded = new Set(SOURCES);
/** How many panels' code is on its way. */
let loading = 0;

function load(panel: PanelSource): void {
  if (!unloaded.delete(panel)) return;
  loading += 1;
  panel
    .load()
    .catch((error: unknown) => {
      unloaded.add(panel);
      // Nobody misses a panel that was only loading ahead.
      if (!panel.wanted()) return;
      panel.withdraw();
      reportError("load-panel", error);
      notifyError(`${panel.name} did not open`, "The local server did not answer.");
    })
    .finally(() => {
      loading -= 1;
    });
}

/** Loads a panel as soon as anything asks for it: a click, a key, a link in Chat or the address. */
function loadWanted(): void {
  for (const panel of unloaded) if (panel.wanted()) load(panel);
}
useUi.subscribe(loadWanted);
queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "updated" && event.query.queryKey[0] === "atlas") loadWanted();
});
window.addEventListener("resize", loadWanted);
loadWanted();

/** Loads the panel that `target` opens, while the owner is still reaching for it. */
export function warmPanelFor(target: EventTarget): void {
  if (!(target instanceof Element)) return;
  for (const panel of unloaded) {
    if (panel.openers !== undefined && target.closest(panel.openers)) load(panel);
  }
}

const WARM_AFTER_MS = 1000;

/**
 * Loads the panels not opened yet once the map has settled, so no later open waits for its code.
 * Starting that code up blocks the page, so while a panel, file or diagram is still on its way to
 * the screen, this waits for the next quiet moment.
 */
export function warmPanelsWhenIdle(): void {
  const warm = () => {
    if (loading > 0 || queryClient.isFetching() > 0) warmPanelsWhenIdle();
    else for (const panel of unloaded) if (panel.warmWhenIdle !== false) load(panel);
  };
  window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(warm);
    else warm();
  }, WARM_AFTER_MS);
}
