import path from "node:path";
import type { ProviderId } from "../../shared/atlas.ts";
import type { Roots } from "./model.ts";

export type McpPicker = "mcpServers" | "mcp_servers" | "opencode";

interface ProjectMcpSource {
  /** Relative to the project root. */
  file: string;
  format: "JSON" | "JSONC" | "TOML";
  pick: McpPicker;
}

/**
 * Where one provider keeps what the atlas maps. Data only: nothing here reads the disk. Sources are
 * each harness's own docs, checked 2026-12-28 (see the design notes for links).
 */
export interface ProviderSpec {
  id: ProviderId;
  /** Any one of these existing means the provider is installed. */
  markers(roots: Roots): string[];
  /** User-level skill folders the provider loads, in its own order. */
  userSkillDirs(roots: Roots): string[];
  /** The provider's own skills folder. */
  ownSkillDir(roots: Roots): string;
  /** Folders inside a skills folder that the provider manages itself and that are never skills. */
  managed: readonly string[];
  /** Only real folders count; a linked folder is skipped (learned on the owner's machine). */
  realFoldersOnly: boolean;
  /** Relative to a project root. */
  projectSkillDirs: readonly string[];
  projectRules: readonly string[];
  projectMcp: readonly ProjectMcpSource[];
}

/** `~/.agents/skills` is a fixed path every agentskills.io harness reads, wherever the hub is. */
export const sharedSkillsDir = (roots: Roots): string => path.join(roots.home, ".agents", "skills");

export const CATALOG: readonly ProviderSpec[] = [
  {
    id: "claude",
    markers: (roots) => [roots.claudeDir, roots.claudeJson],
    userSkillDirs: (roots) => [path.join(roots.claudeDir, "skills")],
    ownSkillDir: (roots) => path.join(roots.claudeDir, "skills"),
    managed: ["synced"],
    realFoldersOnly: false,
    projectSkillDirs: [".claude/skills"],
    projectRules: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
    projectMcp: [{ file: ".mcp.json", format: "JSON", pick: "mcpServers" }],
  },
  {
    id: "codex",
    markers: (roots) => [roots.codexDir],
    userSkillDirs: (roots) => [sharedSkillsDir(roots), path.join(roots.codexDir, "skills")],
    ownSkillDir: (roots) => path.join(roots.codexDir, "skills"),
    managed: [],
    realFoldersOnly: false,
    projectSkillDirs: [".agents/skills", ".codex/skills"],
    projectRules: ["AGENTS.override.md", "AGENTS.md"],
    projectMcp: [{ file: ".codex/config.toml", format: "TOML", pick: "mcp_servers" }],
  },
  {
    id: "cursor",
    markers: (roots) => [roots.cursorDir],
    userSkillDirs: (roots) => [
      sharedSkillsDir(roots),
      path.join(roots.cursorDir, "skills"),
      path.join(roots.claudeDir, "skills"),
      path.join(roots.codexDir, "skills"),
    ],
    ownSkillDir: (roots) => path.join(roots.cursorDir, "skills"),
    managed: ["skills-cursor"],
    realFoldersOnly: false,
    projectSkillDirs: [".agents/skills", ".cursor/skills", ".claude/skills", ".codex/skills"],
    projectRules: ["AGENTS.md"],
    projectMcp: [{ file: ".cursor/mcp.json", format: "JSON", pick: "mcpServers" }],
  },
  {
    id: "opencode",
    markers: (roots) => [
      roots.opencodeConfig,
      path.join(roots.opencodeDir, "opencode.jsonc"),
      path.join(roots.opencodeDir, "AGENTS.md"),
    ],
    userSkillDirs: (roots) => [
      path.join(roots.opencodeDir, "skills"),
      ...(roots.env["OPENCODE_DISABLE_CLAUDE_CODE"] === "1"
        ? []
        : [path.join(roots.claudeDir, "skills")]),
      sharedSkillsDir(roots),
    ],
    ownSkillDir: (roots) => path.join(roots.opencodeDir, "skills"),
    managed: [],
    realFoldersOnly: false,
    projectSkillDirs: [".opencode/skills", ".claude/skills", ".agents/skills"],
    projectRules: ["AGENTS.md"],
    projectMcp: [
      { file: "opencode.json", format: "JSONC", pick: "opencode" },
      { file: "opencode.jsonc", format: "JSONC", pick: "opencode" },
    ],
  },
  {
    id: "gemini",
    markers: (roots) => [
      path.join(roots.geminiDir, "settings.json"),
      path.join(roots.geminiDir, "extensions"),
    ],
    userSkillDirs: (roots) => [sharedSkillsDir(roots), path.join(roots.geminiDir, "skills")],
    ownSkillDir: (roots) => path.join(roots.geminiDir, "skills"),
    managed: [],
    realFoldersOnly: false,
    projectSkillDirs: [".agents/skills", ".gemini/skills"],
    projectRules: ["GEMINI.md"],
    projectMcp: [{ file: ".gemini/settings.json", format: "JSON", pick: "mcpServers" }],
  },
  {
    id: "antigravity",
    markers: (roots) => [
      path.join(roots.geminiDir, "config"),
      path.join(roots.geminiDir, "antigravity"),
      path.join(roots.geminiDir, "antigravity-cli"),
    ],
    userSkillDirs: (roots) => [
      path.join(roots.geminiDir, "config", "skills"),
      sharedSkillsDir(roots),
      path.join(roots.geminiDir, "antigravity-cli", "skills"),
      path.join(roots.geminiDir, "skills"),
    ],
    ownSkillDir: (roots) => path.join(roots.geminiDir, "config", "skills"),
    managed: [],
    realFoldersOnly: true,
    projectSkillDirs: [".agents/skills", ".agent/skills"],
    projectRules: ["AGENTS.md", "GEMINI.md", ".agents/AGENTS.md"],
    projectMcp: [{ file: ".agents/mcp_config.json", format: "JSON", pick: "mcpServers" }],
  },
];
