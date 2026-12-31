import type { AtlasNode, Finding } from "../../../shared/atlas.ts";
import type { FindingFilter } from "../state/ui.ts";
import { notify, notifyError } from "../ui/Toasts.tsx";
import type { AtlasIndex } from "./atlasIndex.ts";
import { findingsPrompt, nodePrompt } from "./chatPrompt.ts";
import { plural } from "./format.ts";

const FILTER_NOUN: Record<FindingFilter, string> = {
  all: "finding",
  error: "error",
  warning: "warning",
  info: "note",
};

/** Copies text, invoking `onCopied` on initial or retried success, and offers retry when blocked. */
export async function copyText(text: string, onCopied?: () => void): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    onCopied?.();
    return true;
  } catch {
    notifyError(
      "Could not copy",
      "The browser did not allow access to the clipboard. Click the page and try again.",
      () => void copyText(text, onCopied),
    );
    return false;
  }
}

/** Copies what an agent needs to know about a card, and says where it is meant to go. */
export function copyNodeForChat(index: AtlasIndex, node: AtlasNode, onCopied?: () => void): void {
  void copyText(nodePrompt(index, node), () => {
    onCopied?.();
    notify(`Copied ${node.name} for chat. Paste it into an agent thread.`);
  });
}

/** Copies the active summary findings for chat, naming the exact filtered scope copied. */
export function copySummaryForChat(
  index: AtlasIndex,
  shown: readonly Finding[],
  filter: FindingFilter,
  onCopied?: () => void,
): void {
  if (shown.length === 0) return;
  const scope = plural(shown.length, FILTER_NOUN[filter]);
  void copyText(findingsPrompt(index, [...shown]), () => {
    onCopied?.();
    notify(`Copied ${scope} for chat. Paste it into an agent thread.`);
  });
}
