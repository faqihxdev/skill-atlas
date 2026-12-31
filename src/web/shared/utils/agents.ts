import { DEFAULT_CLAUDE_MODEL, type AgentBackendId } from "../../../shared/atlas.ts";
import { desktop, type ConnectableProviderId } from "./desktop.ts";

const WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** One install guide per agent CLI Chat can drive, as each vendor documents it. */
export const AGENT_INSTALLS: readonly {
  id: AgentBackendId;
  label: string;
  url: string;
  command: string;
}[] = [
  {
    id: "claude",
    label: "Claude Code",
    url: "https://docs.anthropic.com/en/docs/claude-code/overview",
    command: "npm install -g @anthropic-ai/claude-code",
  },
  {
    id: "codex",
    label: "Codex",
    url: "https://github.com/openai/codex",
    command: "npm install -g @openai/codex",
  },
  {
    id: "opencode",
    label: "OpenCode",
    url: "https://opencode.ai",
    command: "npm install -g opencode-ai",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    url: "https://antigravity.google",
    command: WINDOWS
      ? "irm https://antigravity.google/cli/install.ps1 | iex"
      : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    url: "https://geminicli.com",
    command: "npm install -g @google/gemini-cli",
  },
];

/** Display metadata for external agents that Skill Atlas can install its setup skill into. */
export const CONNECTABLE_AGENTS: readonly {
  id: ConnectableProviderId;
  label: string;
  url: string | null;
}[] = [
  { id: "agents", label: "Shared (~/.agents)", url: null },
  {
    id: "claude",
    label: "Claude Code",
    url: "https://docs.anthropic.com/en/docs/claude-code/overview",
  },
  { id: "codex", label: "Codex", url: "https://github.com/openai/codex" },
  { id: "cursor", label: "Cursor", url: "https://cursor.com" },
  { id: "opencode", label: "OpenCode", url: "https://opencode.ai" },
  { id: "antigravity", label: "Antigravity", url: "https://antigravity.google" },
];

function quotedCli(commandPath?: string | null): string {
  if (!commandPath) return "skill-atlas";
  return /\s/.test(commandPath) ? `"${commandPath}"` : commandPath;
}

/** What an agent with a shell runs to keep the bundled setup skill among its own skills. */
export function installSkillCommand(cliCommand?: string | null): string {
  return `${quotedCli(cliCommand)} install-skill --provider all`;
}

/** Short prompt to verify an agent after connecting its Skill Atlas setup skill. */
export const VERIFY_CONNECTION_PROMPT = "Check my Skill Atlas setup";

/** The prompt a person pastes into any agent with a shell, so it sets Skill Atlas up for them. */
export function setupPrompt(
  configFile: string | null,
  cliCommand?: string | null,
  isDesktop: boolean = desktop !== null,
): string {
  const cli = quotedCli(cliCommand);
  const fallbackNote =
    cli === "skill-atlas"
      ? isDesktop
        ? " (if `skill-atlas` is not on PATH, ask me to click Add to PATH in Skill Atlas Preferences)"
        : " (if `skill-atlas` is not on PATH, run `node dist/cli.mjs` from my Skill Atlas checkout, or enable Add to PATH in the desktop app)"
      : "";
  return [
    "Set up Skill Atlas for this computer.",
    "",
    `Skill Atlas maps my agent skills, instruction files and MCP servers. Run \`${cli} skill path\``,
    `(or use the installed \`skill-atlas-setup\` skill if available), read its SKILL.md and follow it${fallbackNote}.`,
    `Start with \`${cli} doctor --json\`.`,
    "",
    "Goal: map every agent skill, instruction file and MCP server I use, grouped so I can scan",
    `them.${configFile ? ` Its config is ${configFile}.` : ""} Show me the config change before you apply it.`,
  ].join("\n");
}

/** Prompt copied from the broken-config banner so an agent can inspect and repair config.json safely. */
export function configFixPrompt(
  configFile: string | null,
  isDesktop: boolean = desktop !== null,
): string {
  const target = configFile ? `\`${configFile}\`` : "my Skill Atlas `config.json`";
  const validateCmd = isDesktop
    ? "`skill-atlas config validate` (or `skill-atlas config schema`; if `skill-atlas` is not on PATH, ask me to click Add to PATH in Skill Atlas Preferences)"
    : "`node dist/cli.mjs config validate` (or `skill-atlas config validate` if on PATH)";
  return [
    `Fix my broken Skill Atlas config at ${target}.`,
    "",
    `Inspect ${target} and run ${validateCmd} to find what is invalid.`,
    "Show me the exact fix before writing the file, and keep my existing settings intact.",
  ].join("\n");
}

/** What Chat is asked when a setup finding is open and a person lets the agent review it. */
export const SETUP_REVIEW_PROMPT = "Review my Skill Atlas setup and propose changes";

/** What Chat is asked to group skills that have no group yet. */
export const GROUP_SKILLS_PROMPT = "Group my ungrouped skills and propose the change";

export interface ResolvedAgentModel {
  /** Model choices to show, prepending an explicit current/default option if unmatched. */
  options: readonly { id: string; label: string }[];
  /** Selected option ID that matches one entry in `options` (or `""` when no model is active). */
  selectedId: string;
  /** Short label for the trigger (never a raw built-in alias ID like `claude-sonnet-5-6`). */
  label: string | null;
}

/**
 * Resolves the active model against the backend's list so model pickers never leave every option
 * unchecked or silently fall back to the first item.
 */
export function resolveAgentModel(
  backend: AgentBackendId,
  models: readonly { id: string; label: string }[],
  activeModel: string | null,
  defaultModel: string | null,
): ResolvedAgentModel {
  const current = activeModel ?? defaultModel;
  if (!current) return { options: models, selectedId: "", label: null };
  const exact = models.find((item) => item.id === current);
  if (exact) return { options: models, selectedId: exact.id, label: exact.label };
  // Only the server's built-in Claude default maps to Claude's `sonnet` entry; pinned Sonnet
  // versions such as `claude-sonnet-4-5` stay explicit so switching to `sonnet` still works.
  if (backend === "claude" && current === DEFAULT_CLAUDE_MODEL) {
    const sonnet = models.find((item) => item.id === "sonnet");
    if (sonnet) return { options: models, selectedId: sonnet.id, label: sonnet.label };
  }
  const label = current === defaultModel ? `${current} (default)` : `${current} (current)`;
  return {
    options: [{ id: current, label }, ...models],
    selectedId: current,
    label: current,
  };
}
