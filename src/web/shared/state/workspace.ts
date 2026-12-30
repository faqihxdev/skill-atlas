import { create } from "zustand";

export const GLOBAL_WORKSPACE = "global";
const PARAM = "workspace";
const STORAGE_KEY = "skill-atlas-workspace";
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function readStored(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStored(id: string | null): void {
  try {
    if (id === null) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // Private windows can refuse storage; the address still keeps the place.
  }
}

/** The address wins, so two tabs can show two workspaces; the last one picked here fills in. */
function initialWorkspace(): { active: string; undecided: boolean } {
  if (typeof window === "undefined") return { active: GLOBAL_WORKSPACE, undecided: false };
  const fromUrl = new URLSearchParams(window.location.search).get(PARAM);
  const picked = fromUrl ?? readStored();
  return {
    active: picked !== null && ID.test(picked) ? picked : GLOBAL_WORKSPACE,
    undecided: picked === null,
  };
}

function writeUrl(id: string): void {
  const url = new URL(window.location.href);
  if (id === GLOBAL_WORKSPACE) url.searchParams.delete(PARAM);
  else url.searchParams.set(PARAM, id);
  if (url.href !== window.location.href) {
    window.history.replaceState(window.history.state, "", url);
  }
}

interface WorkspaceState {
  /** `global`, or the ID of the project workspace whose layer the map adds. */
  active: string;
  /** Neither the address nor this browser's storage names one, so the configured default may open. */
  undecided: boolean;
  /** Remembers what a person picked, Global included. */
  setActive: (id: string) => void;
  /** Opens the configured default for a browser with no pick of its own; true when the map must change. */
  openDefault: (id: string) => boolean;
  /** Goes to Global because the workspace is gone, and forgets it as this browser's pick. */
  leave: () => void;
}

export const useWorkspace = create<WorkspaceState>()((set, get) => ({
  ...initialWorkspace(),
  setActive: (id) => {
    const next = ID.test(id) ? id : GLOBAL_WORKSPACE;
    writeUrl(next);
    writeStored(next);
    if (get().active !== next || get().undecided) set({ active: next, undecided: false });
  },
  openDefault: (id) => {
    const { active, undecided } = get();
    if (!undecided) return false;
    const next = ID.test(id) ? id : active;
    set({ active: next, undecided: false });
    return next !== active;
  },
  leave: () => {
    writeUrl(GLOBAL_WORKSPACE);
    writeStored(null);
    set({ active: GLOBAL_WORKSPACE, undecided: false });
  },
}));

/** The query string that scopes `/api/atlas` and `/api/events` to the active workspace. */
export function workspaceQuery(): string {
  const active = useWorkspace.getState().active;
  return active === GLOBAL_WORKSPACE ? "" : `?workspace=${encodeURIComponent(active)}`;
}
