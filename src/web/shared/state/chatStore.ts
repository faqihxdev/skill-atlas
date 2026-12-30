import { create } from "zustand";
import type {
  AgentBackendId,
  ChatAction,
  ChatHistoryEntry,
  ChatStatus,
} from "../../../shared/atlas.ts";
import { api, AskFailure } from "../api/client.ts";
import { reportError } from "../api/report.ts";
import type { SavedScroll } from "../hooks/useStickToBottom.ts";
import { notify, retireUndo } from "../ui/Toasts.tsx";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import { executeChatAction, snapshotUiState } from "../utils/chatActions.ts";
import { nextPaint, onNextFrame } from "../utils/frames.ts";
import { AGENT_SHORT_NAME, useChatAgent } from "./chatAgent.ts";
import { useUi } from "./ui.ts";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  state: "streaming" | "done" | "error" | "cancelled";
  startedAt?: number;
  status?: ChatStatus | null;
  actions?: ChatAction[];
  steps?: string[];
  model?: string;
  /** The agent that answered, when the server said. */
  backend?: AgentBackendId;
  seconds?: number;
  errorMessage?: string;
  retryText?: string;
}

type MessagePatch = (message: ChatMessage) => ChatMessage;

interface ClearedSnapshot {
  messages: ChatMessage[];
  draft: string;
  queuedText: string | null;
  scroll: SavedScroll;
  chatHighlight: { nodeIds: string[]; label: string } | null;
}

interface ChatState {
  sessionId: string | null;
  messages: ChatMessage[];
  draft: string;
  /** One or more follow-up lines queued while the agent is replying, sent when the reply ends. */
  queuedText: string | null;
  /** Unread outcome when a reply finished or failed while Chat was minimized; clears on open. */
  unreadStatus: "reply" | "error" | null;
  /** Most recent closed or cleared conversation in this tab, resumable even after Undo expires. */
  lastClosed: ClearedSnapshot | null;
  scroll: SavedScroll;
  /** Bumped when a new send or retry should snap and re-pin the scroll viewport to the bottom. */
  pinNonce: number;
  /** Bumped whenever chat is opened or focused, so the composer grabs focus cleanly. */
  focusNonce: number;
  /** Polite screen-reader announcement for turn completion. */
  announcement: string;
  /** Replies whose steps are unfolded. Kept here, so they stay so when Chat docks or floats. */
  openStepMessageIds: string[];
  /** Actions whose target is gone, as places in their message's list, by message ID. */
  missingActionChips: Record<string, number[]>;

  toggleSteps: (messageId: string) => void;
  markActionMissing: (messageId: string, at: number) => void;
  setDraft: (draft: string) => void;
  setScroll: (scroll: SavedScroll) => void;
  queueFollowUp: (text: string) => void;
  clearQueued: (restoreToDraft?: boolean) => void;
  openComposer: (prefill?: string, options?: { focus?: boolean }) => void;
  /** Opens the composer with a quoted passage appended under any existing draft. */
  quote: (passage: string) => void;
  /** Minimizes an open Chat when it has messages, a draft or a queued follow-up, else closes it. */
  dismiss: () => "minimized" | "closed" | "noop";
  send: (
    text: string,
    index: AtlasIndex,
    options?: { keepUndo?: boolean; fromQueue?: boolean; preserveDraft?: boolean },
  ) => void;
  retry: (assistantId: string, index: AtlasIndex) => void;
  stop: () => boolean;
  resumeLastClosed: () => void;
  clear: (options?: { undoLabel?: string }) => void;
  /** Ends the conversation (stops in-flight turn, deletes server session, clears messages) and hides the panel. */
  close: () => void;
  /**
   * Answers with another agent or model from the next turn on. The transcript stays, and the new
   * agent's first turn carries it as history.
   */
  switchAgent: (backend: AgentBackendId, model: string | null) => void;
}

/** The reply being streamed. */
interface LiveTurn {
  assistantId: string;
  controller: AbortController;
  /** Shows what has arrived since the last frame. */
  flush: () => void;
}

let liveTurn: LiveTurn | null = null;
let nextId = 0;

/** Stops the running reply, if there is one, and keeps all of it that has arrived. */
function endLiveTurn(): LiveTurn | null {
  const turn = liveTurn;
  turn?.flush();
  turn?.controller.abort();
  liveTurn = null;
  return turn;
}

function makeId(prefix: string): string {
  nextId += 1;
  return `${prefix}-${nextId}`;
}

/** Collects completed (user, assistant) turn pairs before `beforeAssistantId` for Undo seeding. */
function priorHistoryFor(
  messages: readonly ChatMessage[],
  beforeAssistantId: string,
): ChatHistoryEntry[] {
  const stopAt = messages.findIndex((item) => item.id === beforeAssistantId);
  const slice = stopAt === -1 ? messages : messages.slice(0, stopAt);
  const prior = slice.at(-1)?.role === "user" ? slice.slice(0, -1) : slice;
  const entries: ChatHistoryEntry[] = [];
  for (let i = 0; i < prior.length; i += 1) {
    const user = prior[i];
    const assistant = prior[i + 1];
    if (user?.role !== "user" || assistant?.role !== "assistant") continue;
    if (assistant.state !== "done") continue;
    const userText = user.text.trim();
    const assistantText = assistant.text.trim();
    if (!userText || !assistantText) continue;
    entries.push(
      { role: "user", text: userText.slice(0, 4000) },
      { role: "assistant", text: assistantText.slice(0, 4000) },
    );
    i += 1;
  }
  return entries.slice(-20);
}

function mergeQueuedIntoDraft(queued: string | null, draft: string): string {
  if (!queued) return draft;
  const trimmedDraft = draft.trim();
  return trimmedDraft ? `${queued}\n${draft}` : queued;
}

/** Concise phase label for minimized Chat indicators from the latest tool or stream status. */
export function chatStreamingPhase(statusText: string | null | undefined): string {
  if (!statusText) return "Thinking…";
  if (statusText === "Writing…") return "Writing…";
  if (statusText.startsWith("Reading")) return "Reading…";
  if (statusText.startsWith("Searching") || statusText.startsWith("Listing")) return "Searching…";
  return "Thinking…";
}

export const useChatStore = create<ChatState>()((set, get) => {
  const buildSnapshot = (prev: ChatState): ClearedSnapshot | null => {
    const hasSomething =
      prev.messages.length > 0 || prev.draft.trim().length > 0 || prev.queuedText !== null;
    if (!hasSomething) return null;
    const focus = useUi.getState().mapFocus;
    return {
      messages: prev.messages.map((message) =>
        message.state === "streaming" ? { ...message, status: null, state: "cancelled" } : message,
      ),
      draft: prev.draft,
      queuedText: prev.queuedText,
      scroll: prev.scroll,
      chatHighlight:
        focus?.kind === "chat" ? { nodeIds: [...focus.nodeIds], label: focus.label } : null,
    };
  };

  const restoreSnapshot = (
    snapshot: ClearedSnapshot,
    options?: { keepCurrentDraft?: boolean; dropQueue?: boolean },
  ) => {
    get().stop();
    const id = get().sessionId;
    if (id) void api.closeChat(id).catch(() => undefined);
    useUi.getState().setChatFocus(snapshot.chatHighlight);
    useUi.getState().openChat();
    useUi.getState().easeChatSize();
    set((state) => ({
      sessionId: null,
      messages: snapshot.messages,
      draft:
        state.draft.trim().length > 0
          ? options?.keepCurrentDraft
            ? state.draft
            : mergeQueuedIntoDraft(snapshot.draft.trim() ? snapshot.draft : null, state.draft)
          : snapshot.draft,
      queuedText: options?.dropQueue ? null : snapshot.queuedText,
      unreadStatus: null,
      lastClosed: null,
      scroll: snapshot.scroll,
      focusNonce: state.focusNonce + 1,
      announcement: "",
    }));
  };

  const offerUndo = (label: string, snapshot: ClearedSnapshot) => {
    notify(label, {
      label: "Undo",
      key: "chat-clear",
      run: () => restoreSnapshot(snapshot),
    });
  };

  const streamTurn = (assistantId: string, text: string, index: AtlasIndex) => {
    const turnId = makeId("turn");

    const stateNow = get();
    const existingSessionId = stateNow.sessionId;
    const history =
      existingSessionId === null ? priorHistoryFor(stateNow.messages, assistantId) : [];
    const uiState = snapshotUiState(index);
    const agent = useChatAgent.getState();

    const updateAssistant = (patch: MessagePatch) => {
      set((state) => ({
        messages: state.messages.map((message) =>
          message.id === assistantId ? patch(message) : message,
        ),
      }));
    };

    let waiting: MessagePatch[] = [];
    let cancelFrame: (() => void) | null = null;
    const flush = () => {
      cancelFrame?.();
      cancelFrame = null;
      if (waiting.length === 0) return;
      const patches = waiting;
      waiting = [];
      updateAssistant((message) => patches.reduce((next, patch) => patch(next), message));
    };
    /** Many tokens and steps can arrive within one frame, so they show together, in their order. */
    const updateNextFrame = (patch: MessagePatch) => {
      waiting.push(patch);
      cancelFrame ??= onNextFrame(flush);
    };

    const turn: LiveTurn = { assistantId, controller: new AbortController(), flush };
    liveTurn = turn;

    api
      .chat(
        {
          ...(existingSessionId ? { sessionId: existingSessionId } : {}),
          ...(history.length > 0 ? { history } : {}),
          message: text,
          uiState,
          ...(agent.backend ? { backend: agent.backend } : {}),
          ...(agent.backend && agent.model ? { model: agent.model } : {}),
        },
        turn.controller.signal,
        {
          onSession: (sessionId) => {
            if (liveTurn !== turn) return;
            set({ sessionId });
          },
          onStatus: (status) => {
            if (liveTurn !== turn) return;
            updateNextFrame((message) => {
              const steps = message.steps ?? [];
              // Only a tool step raises the count, so the trace grows with it and never lists a phase.
              return status.steps > steps.length
                ? { ...message, status, steps: [...steps, status.text] }
                : { ...message, status };
            });
          },
          onDelta: (delta) => {
            if (liveTurn !== turn) return;
            updateNextFrame((message) => ({
              ...message,
              text: message.text + delta.text,
              ...(delta.text.trim() !== "" && message.status?.text !== "Writing…"
                ? { status: { text: "Writing…", steps: message.status?.steps ?? 0 } }
                : {}),
            }));
          },
          onAction: async (action) => {
            if (liveTurn !== turn) return;
            flush();
            executeChatAction(action, index, { source: "live", turnId });
            updateAssistant((message) => ({
              ...message,
              actions: [...(message.actions ?? []), action],
            }));
            // An action can redraw the map and the reader, so the next one waits for that to show.
            await nextPaint();
          },
        },
      )
      .then((result) => {
        if (liveTurn !== turn) return;
        flush();
        liveTurn = null;
        set((state) => {
          const minimized = useUi.getState().chatMinimized;
          return {
            sessionId: result.sessionId,
            unreadStatus: minimized ? "reply" : null,
            announcement: minimized
              ? "Chat reply ready."
              : `${(result.backend ? AGENT_SHORT_NAME[result.backend] : null) ?? useChatAgent.getState().label ?? "The agent"} replied.`,
            ...(minimized ? { scroll: { ...state.scroll, pinned: true, anchor: "turn" } } : {}),
          };
        });
        updateAssistant((message) => ({
          ...message,
          text: result.answer,
          actions: result.actions,
          steps: result.steps,
          model: result.model,
          ...(result.backend ? { backend: result.backend } : {}),
          seconds: result.seconds,
          status: null,
          state: "done",
        }));
        const queued = get().queuedText;
        if (queued) {
          set({ queuedText: null });
          get().send(queued, index, { fromQueue: true, keepUndo: true });
        }
      })
      .catch((error: unknown) => {
        if (liveTurn !== turn || turn.controller.signal.aborted) return;
        flush();
        liveTurn = null;
        if (!(error instanceof AskFailure)) reportError("ask", error);
        const errorMessage =
          error instanceof AskFailure ? error.message : "The local server did not answer.";
        // Return any queued follow-up to the composer on failure so it never fires out of order later.
        set((state) => {
          const minimized = useUi.getState().chatMinimized;
          return {
            announcement: minimized ? `Chat failed. ${errorMessage}` : "",
            unreadStatus: minimized ? "error" : null,
            queuedText: null,
            draft: mergeQueuedIntoDraft(state.queuedText, state.draft),
            ...(minimized ? { scroll: { ...state.scroll, pinned: true, anchor: "turn" } } : {}),
          };
        });
        updateAssistant((message) => ({
          ...message,
          status: null,
          state: "error",
          errorMessage,
        }));
      });
  };

  return {
    sessionId: null,
    messages: [],
    draft: "",
    queuedText: null,
    unreadStatus: null,
    lastClosed: null,
    scroll: { top: 0, pinned: true, anchor: "turn" },
    pinNonce: 0,
    focusNonce: 0,
    announcement: "",
    openStepMessageIds: [],
    missingActionChips: {},

    toggleSteps: (messageId) =>
      set((state) => ({
        openStepMessageIds: state.openStepMessageIds.includes(messageId)
          ? state.openStepMessageIds.filter((id) => id !== messageId)
          : [...state.openStepMessageIds, messageId],
      })),
    markActionMissing: (messageId, at) =>
      set((state) => ({
        missingActionChips: {
          ...state.missingActionChips,
          [messageId]: [...new Set([...(state.missingActionChips[messageId] ?? []), at])],
        },
      })),
    setDraft: (draft) => set({ draft }),
    setScroll: (scroll) => set({ scroll }),

    queueFollowUp: (rawText) => {
      const text = rawText.trim();
      if (!text) return;
      set((state) => ({
        queuedText: state.queuedText ? `${state.queuedText}\n${text}` : text,
        draft: "",
        focusNonce: state.focusNonce + 1,
      }));
    },

    clearQueued: (restoreToDraft = false) =>
      set((state) => ({
        queuedText: null,
        ...(restoreToDraft && state.queuedText
          ? { draft: mergeQueuedIntoDraft(state.queuedText, state.draft) }
          : {}),
        focusNonce: restoreToDraft ? state.focusNonce + 1 : state.focusNonce,
      })),

    openComposer: (prefill, options) => {
      useUi.getState().openChat();
      const shouldFocus = options?.focus ?? true;
      set((state) => ({
        ...(prefill !== undefined ? { draft: prefill } : {}),
        unreadStatus: null,
        announcement: "",
        ...(shouldFocus ? { focusNonce: state.focusNonce + 1 } : {}),
      }));
    },

    quote: (passage) => {
      const { draft, openComposer } = get();
      openComposer(draft.trim() === "" ? passage : `${draft.trimEnd()}\n\n${passage}`);
    },

    dismiss: () => {
      const ui = useUi.getState();
      if (!ui.chatOpen || ui.chatMinimized) return "noop";
      ui.clearMapPreview("chat");
      const { messages, draft, queuedText } = get();
      if (messages.length > 0 || draft.trim().length > 0 || queuedText !== null) {
        ui.minimizeChat();
        return "minimized";
      }
      ui.closeChat();
      return "closed";
    },

    send: (rawText, index, options) => {
      const text = rawText.trim();
      if (!text) return;
      const fromQueue = options?.fromQueue === true;
      const preserveDraft = fromQueue || options?.preserveDraft === true;
      if (!options?.keepUndo) retireUndo("chat-clear");
      if (!fromQueue) {
        get().stop();
        useUi.getState().openChat();
      }

      const userMsg: ChatMessage = {
        id: makeId("u"),
        role: "user",
        text,
        state: "done",
      };
      const assistantId = makeId("a");
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: "assistant",
        text: "",
        state: "streaming",
        startedAt: Date.now(),
        status: null,
        actions: [],
        steps: [],
        retryText: text,
      };

      if (get().messages.length === 0) useUi.getState().easeChatSize();
      set((state) => ({
        ...(preserveDraft ? {} : { draft: "" }),
        ...(fromQueue ? {} : { focusNonce: state.focusNonce + 1 }),
        unreadStatus: null,
        lastClosed: null,
        messages: [...state.messages, userMsg, assistantMsg],
        scroll: { ...state.scroll, pinned: true, anchor: "turn" },
        pinNonce: state.pinNonce + 1,
        announcement: "",
      }));

      streamTurn(assistantId, text, index);
    },

    retry: (assistantId, index) => {
      if (liveTurn) return;
      const messages = get().messages;
      const target = messages.find(
        (message) => message.id === assistantId && message.role === "assistant",
      );
      const retryText = target?.retryText?.trim();
      if (!target || !retryText) return;

      const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
      // Older historical messages re-ask at the bottom to keep transcript order intact without
      // clearing any unsent composer draft; the trailing failed/stopped reply retries in place.
      if (lastAssistant?.id !== assistantId) {
        get().send(retryText, index, { preserveDraft: true });
        return;
      }

      retireUndo("chat-clear");
      useUi.getState().openChat();

      set((state) => ({
        unreadStatus: null,
        lastClosed: null,
        messages: state.messages.map((message) =>
          message.id === assistantId
            ? {
                id: message.id,
                role: "assistant",
                text: "",
                state: "streaming",
                startedAt: Date.now(),
                status: null,
                actions: [],
                steps: [],
                retryText,
              }
            : message,
        ),
        missingActionChips: { ...state.missingActionChips, [assistantId]: [] },
        scroll: { ...state.scroll, pinned: true, anchor: "turn" },
        pinNonce: state.pinNonce + 1,
        focusNonce: state.focusNonce + 1,
        announcement: "",
      }));

      streamTurn(assistantId, retryText, index);
    },

    stop: () => {
      const stopped = endLiveTurn();
      if (!stopped) return false;
      set((state) => ({
        queuedText: null,
        draft: mergeQueuedIntoDraft(state.queuedText, state.draft),
        announcement: "",
        messages: state.messages.map((message) =>
          message.id === stopped.assistantId
            ? { ...message, status: null, state: "cancelled" }
            : message,
        ),
      }));
      return true;
    },

    resumeLastClosed: () => {
      const saved = get().lastClosed;
      if (!saved) return;
      retireUndo("chat-clear");
      // Preserve any new draft typed since closing, and never resurrect a stale queue from a closed chat.
      restoreSnapshot(saved, { keepCurrentDraft: true, dropQueue: true });
    },

    clear: (options) => {
      endLiveTurn();
      const prev = get();
      const snapshot = buildSnapshot(prev);
      const id = prev.sessionId;
      if (id) void api.closeChat(id).catch(() => undefined);
      useUi.getState().clearMapFocus({ onlyKind: "chat", restorePrior: true });
      useUi.getState().clearMapPreview("chat");
      useUi.getState().easeChatSize();
      set((state) => ({
        sessionId: null,
        messages: [],
        draft: "",
        queuedText: null,
        unreadStatus: null,
        lastClosed: snapshot && snapshot.messages.length > 0 ? snapshot : state.lastClosed,
        scroll: { top: 0, pinned: true, anchor: "turn" },
        focusNonce: state.focusNonce + 1,
        announcement: "",
      }));
      if (snapshot) offerUndo(options?.undoLabel ?? "Chat cleared.", snapshot);
    },

    switchAgent: (backend, model) => {
      const agent = useChatAgent.getState();
      if (agent.backend === backend && agent.model === model) return;
      agent.choose(backend, model);
      const id = get().sessionId;
      if (id === null) return;
      // The old agent's session ends; the next turn opens a new one seeded with this transcript.
      endLiveTurn();
      void api.closeChat(id).catch(() => undefined);
      set({ sessionId: null });
    },

    close: () => {
      endLiveTurn();
      const prev = get();
      const snapshot = buildSnapshot(prev);
      const id = prev.sessionId;
      if (id) void api.closeChat(id).catch(() => undefined);
      useUi.getState().clearMapFocus({ onlyKind: "chat", restorePrior: true });
      useUi.getState().clearMapPreview("chat");
      useUi.getState().closeChat();
      set((state) => ({
        sessionId: null,
        messages: [],
        draft: "",
        queuedText: null,
        unreadStatus: null,
        lastClosed: snapshot && snapshot.messages.length > 0 ? snapshot : state.lastClosed,
        scroll: { top: 0, pinned: true, anchor: "turn" },
        announcement: "",
      }));
      if (snapshot) offerUndo("Chat closed.", snapshot);
    },
  };
});
