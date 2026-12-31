import { QueryClient, useMutation, useQuery } from "@tanstack/react-query";
import {
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  type Atlas,
  type FileContent,
  type SearchResponse,
} from "../../../shared/atlas.ts";
import { GLOBAL_WORKSPACE, useWorkspace } from "../state/workspace.ts";
import { preloadMermaid } from "../ui/mermaidPreload.ts";
import { notify, notifyError, retireUndo } from "../ui/Toasts.tsx";
import { findingSelector, focusAfterAtlas, UNDO_FALLBACKS } from "../utils/focus.ts";
import { api, HttpError } from "./client.ts";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { staleTime: Number.POSITIVE_INFINITY, retry: 1, refetchOnWindowFocus: false },
  },
});

export const DESKTOP_STATE_KEY = ["desktop-state"] as const;
export const AGENT_CONNECTIONS_KEY = ["agent-connections"] as const;
export const UPDATE_STATUS_KEY = ["desktop-update"] as const;

const MAX_RETRY_MS = 10_000;

/** The server pushes a change event; everything read from disk is refetched, skipping desktop OS probes. */
export function invalidateAll(): void {
  void queryClient.invalidateQueries({
    predicate: (query) =>
      query.queryKey[0] !== DESKTOP_STATE_KEY[0] &&
      query.queryKey[0] !== AGENT_CONNECTIONS_KEY[0] &&
      query.queryKey[0] !== UPDATE_STATUS_KEY[0],
  });
}

let atlasInFlight = 0;
let atlasFetchSeq = 0;
const atlasFlightListeners = new Set<() => void>();

function notifyAtlasFlight(): void {
  for (const listener of atlasFlightListeners) listener();
}

export function subscribeAtlasInFlight(listener: () => void): () => void {
  atlasFlightListeners.add(listener);
  return () => {
    atlasFlightListeners.delete(listener);
  };
}

export function isAtlasInFlight(): boolean {
  return atlasInFlight > 0;
}

async function fetchActiveAtlas(signal: AbortSignal): Promise<Atlas> {
  try {
    return await api.atlas(signal);
  } catch (error) {
    // A workspace removed in another tab or by hand: show the global map rather than nothing.
    const { active, leave } = useWorkspace.getState();
    if (!(error instanceof HttpError) || error.status !== 404 || active === GLOBAL_WORKSPACE) {
      throw error;
    }
    leave();
    return await api.atlas(signal);
  }
}

async function fetchAtlasTracked({ signal }: { signal: AbortSignal }) {
  atlasFetchSeq += 1;
  atlasInFlight += 1;
  notifyAtlasFlight();
  try {
    const atlas = await fetchActiveAtlas(signal);
    const { openDefault } = useWorkspace.getState();
    return openDefault(atlas.defaultWorkspace ?? GLOBAL_WORKSPACE)
      ? await fetchActiveAtlas(signal)
      : atlas;
  } finally {
    atlasInFlight -= 1;
    notifyAtlasFlight();
  }
}

/**
 * Shows another workspace's map; the map glides to it as it does after a rescan. Its files may have
 * changed while no stream reported it, so what was read of them before is read again too.
 */
export function switchWorkspace(id: string): void {
  const { active, setActive } = useWorkspace.getState();
  setActive(id);
  if (active !== id) invalidateAll();
}

/** Goes back to Global because the workspace on screen is about to be removed. */
export function leaveWorkspace(): void {
  useWorkspace.getState().leave();
  void queryClient.invalidateQueries({ queryKey: ["atlas"] });
}

export function useAtlasQuery() {
  return useQuery({
    queryKey: ["atlas"],
    queryFn: fetchAtlasTracked,
    // Until the first atlas arrives there is nothing to show, so keep trying with a capped backoff.
    retry: (failures) => queryClient.getQueryData(["atlas"]) === undefined || failures < 2,
    retryDelay: (attempt) => Math.min(MAX_RETRY_MS, 500 * 2 ** attempt),
  });
}

async function fetchFile(nodeId: string, path: string, workspace: string): Promise<FileContent> {
  const result = await api.file(nodeId, path, workspace);
  if (result.text.includes("```mermaid")) void preloadMermaid();
  return result;
}

export function useFileQuery(nodeId: string, path: string, enabled: boolean) {
  const workspace = useWorkspace((state) => state.active);
  return useQuery({
    queryKey: ["file", workspace, nodeId, path],
    queryFn: () => fetchFile(nodeId, path, workspace),
    enabled,
    // The file on screen stays while another file of the same node loads.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === workspace && previousQuery.queryKey[2] === nodeId
        ? previous
        : undefined,
  });
}

/** Warms the file cache on hover or focus so clicking a card renders immediately. */
export function prefetchFile(nodeId: string, path: string): void {
  const workspace = useWorkspace.getState().active;
  void queryClient.prefetchQuery({
    queryKey: ["file", workspace, nodeId, path],
    queryFn: () => fetchFile(nodeId, path, workspace),
  });
}

function searchQueryOptions(query: string, workspace = useWorkspace.getState().active) {
  return {
    queryKey: ["search", workspace, query.toLowerCase()] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.search(query, workspace, signal),
    retry: false,
    retryOnMount: false,
    gcTime: 60_000,
  };
}

/** Cancels the previous search and starts the next request in the input handler, parallel to render. */
export function prefetchSearch(prevQuery: string | null, nextQuery: string | null): void {
  const prevLower = prevQuery?.toLowerCase() ?? null;
  const nextLower = nextQuery?.toLowerCase() ?? null;
  if (prevLower && prevLower !== nextLower) {
    const { queryKey } = searchQueryOptions(prevLower);
    void queryClient.cancelQueries({ queryKey, exact: true });
  }
  if (nextQuery && nextLower !== prevLower) {
    void queryClient.prefetchQuery(searchQueryOptions(nextQuery));
  }
}

/** The answer for exactly this query, joining its request when one is already on the way. */
export function fetchSearch(query: string): Promise<SearchResponse> {
  return queryClient.fetchQuery(searchQueryOptions(query));
}

export function useSearchQuery(query: string, keepPrevious: boolean) {
  const lower = query.toLowerCase();
  const workspace = useWorkspace((state) => state.active);
  const enabled = query.length >= SEARCH_MIN_LENGTH && query.length <= SEARCH_MAX_LENGTH;
  return useQuery({
    ...searchQueryOptions(query, workspace),
    enabled,
    placeholderData: (previousData, previousQuery) => {
      if (!enabled || !keepPrevious || previousQuery?.queryKey[1] !== workspace) return undefined;
      const prevKey = previousQuery.queryKey[2];
      if (typeof prevKey !== "string") return undefined;
      if (!lower.includes(prevKey) && !prevKey.includes(lower)) return undefined;
      // Widening a zero-hit query can match again; never flash a stale "Nothing matches".
      if (previousData && previousData.hits.length === 0 && !lower.includes(prevKey)) {
        return undefined;
      }
      return previousData;
    },
  });
}

interface DismissInput {
  findingId: string;
  dismissed: boolean;
  title: string;
  /** Candidate selectors to focus after the updated list renders. */
  focusAfter?: readonly (string | null | undefined)[];
  /** Candidate selectors to focus if the dismissal is undone and the row sits in a folded group. */
  undoFocus?: readonly (string | null | undefined)[];
  /** Runs once the server confirms and updates the local atlas cache. */
  onApplied?: () => void;
  /** Runs when the dismissal is undone via toast or Ctrl+Z, replacing the default summary focus. */
  onUndo?: () => void;
}

function findingStateSettled(atlas: Atlas, findingId: string, dismissed: boolean): boolean {
  const finding = atlas.findings.find((item) => item.id === findingId);
  return !finding || finding.dismissed === dismissed;
}

/**
 * Shows a saved dismissal at once. The server also announces the change, which refetches the atlas
 * here and in other tabs, so refetching here as well would only ask twice.
 */
function showDismissed(findingId: string, dismissed: boolean): void {
  queryClient.setQueryData<Atlas>(["atlas"], (atlas) => {
    if (!atlas) return atlas;
    const existing = atlas.findings.find((finding) => finding.id === findingId);
    if (!existing || existing.dismissed === dismissed) return atlas;
    return {
      ...atlas,
      findings: atlas.findings.map((finding) =>
        finding.id === findingId ? { ...finding, dismissed } : finding,
      ),
    };
  });
}

async function undoDismiss(
  findingId: string,
  undoFocus?: readonly (string | null | undefined)[],
  onUndo?: () => void,
): Promise<void> {
  const fetchBefore = atlasFetchSeq;
  try {
    await api.setDismissed(findingId, false);
    // Cancel any pre-write refetch that could still carry stale dismissal state without cancelling a newer SSE fetch.
    if (atlasFetchSeq === fetchBefore) {
      await queryClient.cancelQueries({ queryKey: ["atlas"] });
    }
    showDismissed(findingId, false);
    if (onUndo) {
      onUndo();
    } else {
      focusAfterAtlas(
        [findingSelector(findingId), ...(undoFocus ?? []), ...UNDO_FALLBACKS],
        (atlas) => findingStateSettled(atlas, findingId, false),
      );
    }
  } catch {
    notifyError(
      "Could not bring the finding back",
      "The local server did not save the change.",
      () => void undoDismiss(findingId, undoFocus, onUndo),
    );
    await queryClient.invalidateQueries({ queryKey: ["atlas"] });
  }
}

/** Saves a finding's dismissed state with unified confirmation, Undo, focus, and retry handling. */
export async function setFindingDismissed(input: DismissInput): Promise<void> {
  const undoKey = `dismiss:${input.findingId}`;
  const fetchBefore = atlasFetchSeq;
  try {
    await api.setDismissed(input.findingId, input.dismissed);
    if (atlasFetchSeq === fetchBefore) {
      await queryClient.cancelQueries({ queryKey: ["atlas"] });
    }
    showDismissed(input.findingId, input.dismissed);
    if (input.dismissed) {
      notify(`Dismissed “${input.title}”`, {
        label: "Undo",
        key: undoKey,
        run: () => void undoDismiss(input.findingId, input.undoFocus, input.onUndo),
      });
    } else {
      retireUndo(undoKey);
    }
    input.onApplied?.();
    if (input.focusAfter && input.focusAfter.length > 0) {
      focusAfterAtlas(input.focusAfter, (atlas) =>
        findingStateSettled(atlas, input.findingId, input.dismissed),
      );
    }
  } catch {
    notifyError(
      input.dismissed ? "Could not dismiss the finding" : "Could not bring the finding back",
      "The local server did not save the change.",
      () => void setFindingDismissed(input),
    );
    await queryClient.invalidateQueries({ queryKey: ["atlas"] });
  }
}

export function useRescanMutation() {
  const mutation = useMutation({
    mutationFn: api.rescan,
    onError: () =>
      notifyError("The scan did not run", "The local server did not answer.", () =>
        mutation.mutate(),
      ),
    // The server announces the scan before it answers, so the refetch that starts is usually under
    // way already; join it rather than cancel it and ask again.
    onSettled: () => queryClient.invalidateQueries(undefined, { cancelRefetch: false }),
  });
  return mutation;
}
