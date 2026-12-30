import type { ProviderId, Severity } from "./atlas.ts";
import { providerIdSchema } from "./atlas.ts";
import { PROVIDER_NAMES } from "./providers.ts";

export interface RuleInfo {
  id: string;
  /** Severity when it fires; some rules choose between two. */
  severity: Severity;
  description: string;
}

const PER_PROVIDER = (id: ProviderId): RuleInfo[] => [
  {
    id: `${id}-dangling-link`,
    severity: "error",
    description: `A link in ${PROVIDER_NAMES[id]}'s skills folder leads nowhere.`,
  },
  {
    id: `${id}-only-skill`,
    severity: "info",
    description: `${PROVIDER_NAMES[id]} has a skill that is not in the shared folder.`,
  },
];

/** Every audit rule, so settings can list them and `audit.disabledRules` can be checked. */
export const RULES: readonly RuleInfo[] = [
  {
    id: "broken-skill-reference",
    severity: "error",
    description: "Names a skill folder that does not exist.",
  },
  {
    id: "broken-file-reference",
    severity: "warning",
    description: "Points to a file that does not exist.",
  },
  { id: "broken-link", severity: "warning", description: "A Markdown link leads nowhere." },
  {
    id: "missing-path",
    severity: "warning",
    description: "Names a path that is not on this computer.",
  },
  {
    id: "unknown-mcp-server",
    severity: "info",
    description: "Mentions tools of a server no provider registers.",
  },
  { id: "no-skill-file", severity: "error", description: "A skill folder has no SKILL.md." },
  {
    id: "frontmatter-name",
    severity: "error",
    description: "SKILL.md has no name, or one that differs from its folder.",
  },
  {
    id: "frontmatter-description",
    severity: "error",
    description: "SKILL.md has no description, or a very long one.",
  },
  { id: "long-skill-file", severity: "info", description: "SKILL.md is longer than the guide." },
  {
    id: "unreferenced-file",
    severity: "info",
    description: "Nothing points to a file in a skill.",
  },
  {
    id: "registry-stale-row",
    severity: "error",
    description: "REGISTRY.md lists a skill that is not on disk.",
  },
  {
    id: "registry-missing-row",
    severity: "warning",
    description: "REGISTRY.md has no row for a skill.",
  },
  {
    id: "registry-invocation",
    severity: "warning",
    description: "REGISTRY.md and SKILL.md disagree on invocation.",
  },
  {
    id: "mac-sync-mismatch",
    severity: "warning",
    description: "REGISTRY.md says synced; the sync list does not list it.",
  },
  {
    id: "mac-sync-unknown",
    severity: "error",
    description: "The sync list names a skill that is not on disk.",
  },
  {
    id: "unreadable-config",
    severity: "error",
    description: "A provider config could not be read.",
  },
  {
    id: "provider-wiring",
    severity: "error",
    description: "A provider is not wired to the shared setup.",
  },
  ...providerIdSchema.options.flatMap(PER_PROVIDER),
  {
    id: "claude-link-missing",
    severity: "warning",
    description: "A shared skill is not linked into Claude Code.",
  },
  {
    id: "antigravity-missing",
    severity: "warning",
    description: "Antigravity does not see a shared skill.",
  },
  {
    id: "invocation-mismatch",
    severity: "warning",
    description: "Claude and Codex invoke a skill differently.",
  },
  {
    id: "mcp-unregistered",
    severity: "warning",
    description: "REGISTRY.md has no row for a server.",
  },
  {
    id: "mcp-not-configured",
    severity: "info",
    description: "No provider config registers a server.",
  },
  {
    id: "mcp-uneven",
    severity: "info",
    description: "Only some core providers register a server.",
  },
  { id: "skill-name-clash", severity: "info", description: "Two skill folders share a name." },
  {
    id: "skill-shadowed",
    severity: "info",
    description: "A project skill has the name of a user skill.",
  },
  {
    id: "setup-config-invalid",
    severity: "info",
    description: "config.json cannot be used as written.",
  },
  { id: "setup-ungrouped-skills", severity: "info", description: "Many skills and no groups." },
];

export const RULE_IDS: ReadonlySet<string> = new Set(RULES.map((rule) => rule.id));
