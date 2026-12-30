import { create } from "zustand";
import type { AgentBackendId } from "../../../shared/atlas.ts";

/** How a sentence names each agent: "Chat with Codex". */
export const AGENT_SHORT_NAME: Readonly<Record<AgentBackendId, string>> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  gemini: "Gemini",
};

const LABEL_KEY = "skill-atlas-chat-agent";

function readLabel(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const saved = window.localStorage.getItem(LABEL_KEY);
    return saved !== null && Object.values(AGENT_SHORT_NAME).includes(saved) ? saved : null;
  } catch {
    return null;
  }
}

function writeLabel(label: string | null): void {
  try {
    if (label === null) window.localStorage.removeItem(LABEL_KEY);
    else window.localStorage.setItem(LABEL_KEY, label);
  } catch {
    // Storage can be off; the label then waits for Chat to open.
  }
}

interface ChatAgentState {
  /** The agent this tab chose. Null follows the server's configured or first installed one. */
  backend: AgentBackendId | null;
  model: string | null;
  /** The short name of the agent Chat answers with, or null before one is known. */
  label: string | null;
  /**
   * The server's own agent. Remembered between visits, because which CLIs are installed is only
   * asked for when Chat opens.
   */
  fallback: string | null;
  choose: (backend: AgentBackendId | null, model: string | null) => void;
  /** Records the agent the server answers with when this tab has not chosen one. */
  learn: (active: AgentBackendId | null) => void;
}

export const useChatAgent = create<ChatAgentState>()((set) => {
  const saved = readLabel();
  return {
    backend: null,
    model: null,
    label: saved,
    fallback: saved,
    choose: (backend, model) =>
      set((state) => ({
        backend,
        model,
        label: backend ? AGENT_SHORT_NAME[backend] : state.fallback,
      })),
    learn: (active) => {
      const fallback = active ? AGENT_SHORT_NAME[active] : null;
      writeLabel(fallback);
      set((state) => ({
        fallback,
        label: state.backend ? AGENT_SHORT_NAME[state.backend] : fallback,
      }));
    },
  };
});

/** The toolbar's name for Chat: the agent that answers, or plain Chat before one is known. */
export function chatToggleLabel(label: string | null): string {
  return label ? `Chat with ${label}` : "Chat";
}
