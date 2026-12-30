import { useMemo, useState, useSyncExternalStore } from "react";
import {
  isAtlasInFlight,
  queryClient,
  subscribeAtlasInFlight,
  useAtlasQuery,
} from "../api/queries.ts";
import { buildIndex, type AtlasIndex } from "../utils/atlasIndex.ts";

export interface AtlasState {
  index: AtlasIndex | null;
  /** The first load failed at least once and nothing has loaded since. */
  unreachable: boolean;
  /** The last refresh failed, so what is shown is older than what is on disk. */
  stale: boolean;
  retrying: boolean;
  retry: () => void;
}

export function useAtlas(): AtlasState {
  const query = useAtlasQuery();
  const inFlight = useSyncExternalStore(subscribeAtlasInFlight, isAtlasInFlight);
  const index = useMemo(() => (query.data ? buildIndex(query.data) : null), [query.data]);
  // Set by the first failure and cleared by the first success. A manual retry resets the query,
  // which clears its error; this keeps the "not answering" screen, and its button, in place.
  // While the first load keeps retrying, the query is still pending; one failure is enough.
  const [unreachable, setUnreachable] = useState(false);
  const failing = query.error !== null || query.failureCount > 0;
  if (!unreachable && failing && query.data === undefined) setUnreachable(true);
  if (unreachable && query.data !== undefined) setUnreachable(false);
  return {
    index,
    unreachable,
    stale: query.isError && query.data !== undefined,
    retrying: inFlight,
    retry: () => {
      // Cancel any backoff sleep first so manual retry fires an immediate request.
      void queryClient
        .cancelQueries({ queryKey: ["atlas"] })
        .then(() => queryClient.resetQueries({ queryKey: ["atlas"] }));
    },
  };
}
