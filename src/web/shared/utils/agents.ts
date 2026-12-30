import type { AgentBackendId } from "../../../shared/atlas.ts";
import type { ConnectableProviderId } from "./desktop.ts";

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
export function setupPrompt(configFile: string | null, cliCommand?: string | null): string {
  const cli = quotedCli(cliCommand);
  const fallbackNote =
    cli === "skill-atlas"
      ? " (if `skill-atlas` is not on PATH, ask me to click Add to PATH in Skill Atlas Preferences)"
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

/** What Chat is asked when a setup finding is open and a person lets the agent review it. */
export const SETUP_REVIEW_PROMPT = "Review my Skill Atlas setup and propose changes";

/** What Chat is asked to group skills that have no group yet. */
export const GROUP_SKILLS_PROMPT = "Group my ungrouped skills and propose the change";
