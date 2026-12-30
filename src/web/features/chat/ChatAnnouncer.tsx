import { useChatStore } from "../../shared/state/chatStore.ts";

/** Persistent polite live region mounted whenever Chat is open, including minimized and background mobile states. */
export function ChatAnnouncer() {
  const announcement = useChatStore((state) => state.announcement);
  return (
    <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {announcement}
    </span>
  );
}
