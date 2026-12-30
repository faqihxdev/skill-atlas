import {
  AGENT_BACKEND_IDS,
  CHAT_MODEL_NAME,
  type AgentBackendId,
  type ChatBackendInfo,
  type ChatModels,
} from "../../../../shared/atlas.ts";
import { reportError } from "../../../shared/log.ts";
import { acpStarter } from "./acp.ts";
import { codexStarter, listCodexModels } from "./codex.ts";
import {
  backendInfo,
  detectBackends,
  resolveCommand,
  type Detection,
  type DetectOptions,
} from "./detect.ts";
import { runBrief } from "./spawn.ts";
import { BACKENDS, type AgentStarter, type Command } from "./types.ts";

const MODELS_TTL_MS = 10 * 60_000;
const MODELS_TIMEOUT_MS = 5000;
const CLAUDE_MODELS = [
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "fable", label: "Fable" },
];

/** Lists what is installed and what each CLI can run; the HTTP routes and auto-pick read it. */
export interface BackendDetector {
  list: (refresh?: boolean) => Promise<ChatBackendInfo[]>;
  models: (id: AgentBackendId, cwd: string) => Promise<ChatModels>;
}

function lines(text: string | null): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The real CLIs, found again at each start so an install or update needs no restart. */
export function createBackends(
  env: NodeJS.ProcessEnv,
  claudeModel: string,
  cliPaths: () => Partial<Record<AgentBackendId, string>> = () => ({}),
): {
  agents: Record<Exclude<AgentBackendId, "claude">, AgentStarter>;
  detector: BackendDetector;
} {
  const options = (): DetectOptions => ({ env, cliPaths: cliPaths() });
  let cached: Promise<Detection[]> | null = null;
  let cachedFor = "";
  const detections = (refresh = false) => {
    // A path saved in config.json since the last look means the cached answer is stale.
    const key = JSON.stringify(cliPaths());
    if (refresh || !cached || key !== cachedFor) {
      cachedFor = key;
      cached = detectBackends(options());
      cached.catch(() => {
        cached = null;
      });
    }
    return cached;
  };
  const resolve = (id: AgentBackendId) => () => resolveCommand(id, options());
  const acpResolve =
    (id: "opencode" | "antigravity" | "gemini") =>
    async (): Promise<{ command: Command; acpFlag: string[] } | null> => {
      if (id !== "gemini") {
        const command = await resolveCommand(id, options());
        return command ? { command, acpFlag: [] } : null;
      }
      const found = (await detections(true)).find((item) => item.id === "gemini");
      return found?.supported && found.command
        ? { command: found.command, acpFlag: found.acpArgs }
        : null;
    };

  const modelCache = new Map<AgentBackendId, { at: number; value: ChatModels }>();
  const listModels = async (id: AgentBackendId, cwd: string): Promise<ChatModels> => {
    if (id === "claude") return { models: CLAUDE_MODELS, default: claudeModel };
    if (id === "gemini") {
      return { models: [], default: null, reason: "Type a model name Gemini CLI accepts." };
    }
    const command = await resolveCommand(id, options());
    if (!command) {
      return { models: [], default: null, reason: `${BACKENDS[id].label} is not installed.` };
    }
    if (id === "codex") return listCodexModels(command, cwd, MODELS_TIMEOUT_MS);
    const out = await runBrief(command, ["models"], {
      timeoutMs: MODELS_TIMEOUT_MS,
      maxBytes: 256 * 1024,
      cwd,
    });
    const ids = [
      ...new Set(
        lines(out)
          .map((line) => line.split(/\s+/)[0] ?? "")
          .filter(
            (name) => CHAT_MODEL_NAME.test(name) && (id !== "opencode" || name.includes("/")),
          ),
      ),
    ];
    return { models: ids.map((model) => ({ id: model, label: model })), default: null };
  };

  return {
    agents: {
      codex: codexStarter(resolve("codex")),
      opencode: acpStarter("opencode", acpResolve("opencode")),
      antigravity: acpStarter("antigravity", acpResolve("antigravity")),
      gemini: acpStarter("gemini", acpResolve("gemini")),
    },
    detector: {
      list: async (refresh) => (await detections(refresh)).map((item) => backendInfo(item, env)),
      models: async (id, cwd) => {
        const hit = modelCache.get(id);
        if (hit && Date.now() - hit.at < MODELS_TTL_MS) return hit.value;
        try {
          const value = await listModels(id, cwd);
          if (value.models.length > 0) modelCache.set(id, { at: Date.now(), value });
          return value;
        } catch (error) {
          reportError("ask-models", error, { backend: id });
          return {
            models: [],
            default: null,
            reason: `${BACKENDS[id].label} did not list its models. The server log says why.`,
          };
        }
      },
    },
  };
}

/** The first installed backend in Skill Atlas's order that this version can run. */
export function firstSupported(
  backends: readonly ChatBackendInfo[],
  available: (id: AgentBackendId) => boolean,
): AgentBackendId | null {
  for (const id of AGENT_BACKEND_IDS) {
    if (available(id) && backends.find((item) => item.id === id)?.supported) return id;
  }
  return null;
}
