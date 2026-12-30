import { useChatStore } from "../shared/state/chatStore.ts";
import { useUi } from "../shared/state/ui.ts";
import { usePanels } from "./panels.ts";

/** Holds focus until `field` leaves, then hands it over, with anything typed, to the panel's own. */
function standIn(field: HTMLTextAreaElement, panelField: string): () => void {
  const origin = document.activeElement;
  const isChat = panelField === "[data-chat-input]";
  if (isChat) {
    const existing = useChatStore.getState().draft;
    if (existing !== "") {
      field.value = existing;
      field.setSelectionRange(existing.length, existing.length);
    }
  }
  field.focus({ preventScroll: true });

  let composing = false;
  let committedValue = field.value;
  let committedStart = field.selectionStart;
  let committedEnd = field.selectionEnd;
  let committedDirection: HTMLTextAreaElement["selectionDirection"] =
    field.selectionDirection ?? "none";

  const syncSelection = () => {
    if (composing) return;
    committedStart = field.selectionStart;
    committedEnd = field.selectionEnd;
    committedDirection = field.selectionDirection ?? "none";
  };

  const syncCommitted = () => {
    committedValue = field.value;
    committedStart = field.selectionStart;
    committedEnd = field.selectionEnd;
    committedDirection = field.selectionDirection ?? "none";
    if (isChat) useChatStore.getState().setDraft(committedValue);
  };

  const onCompositionStart = () => {
    syncSelection();
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    syncCommitted();
  };
  const onInput = (event: Event) => {
    if (composing || (event instanceof InputEvent && event.isComposing)) return;
    syncCommitted();
  };
  const onSelectionChange = () => {
    if (document.activeElement === field) syncSelection();
  };

  // External draft updates (e.g. a second Ctrl+I quote while Chat is still loading) must stay
  // authoritative rather than being overwritten by stale stand-in text during handoff.
  const unsubscribeChat = isChat
    ? useChatStore.subscribe((state, prev) => {
        if (state.draft !== prev.draft && state.draft !== field.value) {
          field.value = state.draft;
          committedValue = state.draft;
          committedStart = state.draft.length;
          committedEnd = state.draft.length;
          committedDirection = "none";
          field.setSelectionRange(committedStart, committedEnd);
        }
        if (state.focusNonce !== prev.focusNonce) {
          field.focus({ preventScroll: true });
        }
      })
    : null;

  field.addEventListener("compositionstart", onCompositionStart);
  field.addEventListener("compositionend", onCompositionEnd);
  field.addEventListener("input", onInput);
  field.addEventListener("select", syncSelection);
  field.addEventListener("keyup", syncSelection);
  field.addEventListener("mouseup", syncSelection);
  document.addEventListener("selectionchange", onSelectionChange);

  return () => {
    // Capture committed text and remove listeners synchronously before detach so any synthetic
    // compositionend fired during DOM removal cannot inject uncommitted IME preedit text.
    if (!composing) syncSelection();
    const text = committedValue;
    const selStart = committedStart;
    const selEnd = committedEnd;
    const selDirection = committedDirection;
    unsubscribeChat?.();
    field.removeEventListener("compositionstart", onCompositionStart);
    field.removeEventListener("compositionend", onCompositionEnd);
    field.removeEventListener("input", onInput);
    field.removeEventListener("select", syncSelection);
    field.removeEventListener("keyup", syncSelection);
    field.removeEventListener("mouseup", syncSelection);
    document.removeEventListener("selectionchange", onSelectionChange);

    // The panel's field arrives in the same render, and no key can come between.
    queueMicrotask(() => {
      const next = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(panelField);
      if (next) {
        next.focus({ preventScroll: true });
        if (!isChat && text !== "" && next.value !== text) {
          next.setRangeText(text, 0, next.value.length, "end");
          next.dispatchEvent(new Event("input", { bubbles: true }));
        }
        const applySelection = () => {
          if (document.activeElement !== next) return;
          const max = next.value.length;
          if (isChat && next.value !== text) {
            next.setSelectionRange(max, max, "none");
            return;
          }
          next.setSelectionRange(Math.min(selStart, max), Math.min(selEnd, max), selDirection);
        };
        applySelection();
        queueMicrotask(applySelection);
      } else if (origin instanceof HTMLElement && document.activeElement === document.body) {
        // The owner called it off, or the code did not load. The Chat tab opens Chat again on
        // focus, so there it goes to the tab that is open.
        const openTab = origin
          .closest("[data-sheet-tabs]")
          ?.querySelector<HTMLElement>('[aria-selected="true"]');
        (openTab ?? origin).focus({ preventScroll: true });
      }
    });
  };
}

/**
 * Stands in for the field of Search or Chat while its code is on its way, so what the owner types
 * meanwhile reaches the panel instead of running the map's shortcuts.
 */
export function EarlyTyping() {
  const { ChatPanel, CommandPalette } = usePanels();
  const searching = useUi((state) => state.paletteOpen);
  const chatting = useUi((state) => state.chatOpen && !state.chatMinimized);
  const composing = useChatStore((state) => state.focusNonce > 0);
  let panelField = "";
  if (searching && !CommandPalette) panelField = "[data-palette-input]";
  else if (!searching && chatting && composing && !ChatPanel) panelField = "[data-chat-input]";
  if (panelField === "") return null;
  return (
    <textarea
      key={panelField}
      data-early-typing={panelField}
      ref={(field) => (field ? standIn(field, panelField) : undefined)}
      aria-label="Loading"
      className="sr-only"
    />
  );
}
