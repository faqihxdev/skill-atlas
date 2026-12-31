import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Finding, Severity, SkillNode } from "../../../shared/atlas.ts";
import { PROVIDER_NAMES } from "../../../shared/providers.ts";
import { expandTilde, tildePath } from "../../shared/files.ts";
import type { AuditOptions, BrokenRef, ScanResult } from "../../shared/model.ts";

/** True for Skill Atlas's own bundled setup skill installed by `install-skill`. */
function isBundledSetupSkill(skill: SkillNode, home: string): boolean {
  if (skill.bundled === true) return true;
  if (skill.name !== "skill-atlas-setup") return false;
  return existsSync(path.join(expandTilde(skill.path, home), ".skill-atlas-install.json"));
}

export type RawFinding = Omit<Finding, "dismissed">;

/** Past this many skills with no group at all, the map is hard to read without frames. */
const UNGROUPED_HINT_AT = 12;

class Findings {
  private readonly byId = new Map<string, RawFinding>();
  private readonly disabled: ReadonlySet<string>;

  constructor(disabled: ReadonlySet<string>) {
    this.disabled = disabled;
  }

  /** `key` identifies the finding without its line number, so an unrelated edit keeps a dismissal. */
  add(
    rule: string,
    severity: Severity,
    nodeId: string,
    key: string,
    title: string,
    detail: string,
    where: { file?: string | null; line?: number | null } = {},
  ): void {
    if (this.disabled.has(rule)) return;
    const file = where.file ?? null;
    const id = createHash("sha1")
      .update([rule, nodeId, file ?? "", key].join("\u0000"))
      .digest("hex")
      .slice(0, 12);
    if (this.byId.has(id)) return;
    this.byId.set(id, {
      id,
      rule,
      severity,
      title,
      detail,
      nodeId,
      file,
      line: where.line ?? null,
    });
  }

  list(): RawFinding[] {
    const order: Record<Severity, number> = { error: 0, warning: 1, info: 2 };
    return [...this.byId.values()].sort(
      (a, b) =>
        order[a.severity] - order[b.severity] ||
        a.nodeId.localeCompare(b.nodeId) ||
        (a.line ?? 0) - (b.line ?? 0),
    );
  }
}

function brokenRef(findings: Findings, ref: BrokenRef): void {
  const where = { file: ref.file, line: ref.line };
  switch (ref.kind) {
    case "missing-skill":
      findings.add(
        "broken-skill-reference",
        "error",
        ref.nodeId,
        ref.raw,
        "Points to a skill that does not exist",
        `\`${ref.raw}\` names a folder that is not in any skills folder.`,
        where,
      );
      return;
    case "missing-file":
      findings.add(
        "broken-file-reference",
        ref.inAgents ? "warning" : "info",
        ref.nodeId,
        ref.raw,
        "Points to a file that does not exist",
        `\`${ref.raw}\` is not on disk.`,
        where,
      );
      return;
    case "missing-link":
      findings.add(
        "broken-link",
        "warning",
        ref.nodeId,
        ref.raw,
        "Link target does not exist",
        `The link to \`${ref.raw}\` leads nowhere.`,
        where,
      );
      return;
    case "missing-path":
      findings.add(
        "missing-path",
        ref.inAgents ? "warning" : "info",
        ref.nodeId,
        ref.raw,
        "Path not found on this computer",
        `\`${ref.raw}\` does not exist here. It may be stale, or meant for another machine.`,
        where,
      );
      return;
    case "unknown-mcp":
      findings.add(
        "unknown-mcp-server",
        "info",
        ref.nodeId,
        ref.raw,
        "Names an MCP server no provider registers",
        `Tools of \`${ref.raw}\` are mentioned, but no provider config has a server with that ID.`,
        where,
      );
      return;
  }
}

function skillStructure(findings: Findings, skill: SkillNode, options: AuditOptions): void {
  const skillFile = skill.files.find((file) => file.kind === "skill");
  if (!skillFile) {
    findings.add(
      "no-skill-file",
      "error",
      skill.id,
      "",
      "No SKILL.md",
      "The folder has no SKILL.md, so no provider can load it as a skill.",
    );
    return;
  }
  const where = { file: skillFile.path, line: 1 };
  const name = skill.frontmatter["name"];
  if (!name) {
    findings.add(
      "frontmatter-name",
      "error",
      skill.id,
      "missing",
      "Frontmatter has no name",
      "SKILL.md needs a `name` in its frontmatter.",
      where,
    );
  } else if (name !== skill.name) {
    findings.add(
      "frontmatter-name",
      "warning",
      skill.id,
      "mismatch",
      "Name differs from the folder",
      `The frontmatter says \`${name}\` and the folder is \`${skill.name}\`.`,
      where,
    );
  }
  if (skill.description.trim() === "") {
    findings.add(
      "frontmatter-description",
      "error",
      skill.id,
      "missing",
      "Frontmatter has no description",
      "Providers decide when to load a skill from its description.",
      where,
    );
  } else if (skill.description.length > options.descriptionChars) {
    const limit = options.descriptionChars.toLocaleString("en");
    findings.add(
      "frontmatter-description",
      "warning",
      skill.id,
      "long",
      `Description is over ${limit} characters`,
      `It is ${skill.description.length.toLocaleString("en")} characters. Every session carries it, and providers cap it at 1,024.`,
      where,
    );
  }
  if ((skillFile.lines ?? 0) > options.skillLines) {
    findings.add(
      "long-skill-file",
      "info",
      skill.id,
      "",
      `SKILL.md is over ${options.skillLines.toLocaleString("en")} lines`,
      `It is ${skillFile.lines} lines. Consider moving detail into reference files.`,
      where,
    );
  }
}

function orphanFiles(findings: Findings, skill: SkillNode, scan: ScanResult): void {
  const referenced = new Set<string>();
  for (const edge of scan.edges) {
    if (edge.target === skill.id && edge.targetFile) referenced.add(edge.targetFile);
  }
  for (const file of skill.files) {
    const isCandidate =
      file.kind === "reference" ||
      file.kind === "script" ||
      (file.kind === "other" && /\.mdx?$/i.test(file.path) && !/^readme\.md$/i.test(file.path));
    // A test is run by its runner, so nothing needs to point to it.
    const isTest =
      /(^|\/)(tests?|__tests__)\//i.test(file.path) ||
      /(^|\/)(test_[^/]+|[^/]+\.(test|spec)\.[^/]+)$/i.test(file.path);
    if (!isCandidate || isTest || referenced.has(file.path)) continue;
    findings.add(
      "unreferenced-file",
      "info",
      skill.id,
      file.path,
      "Nothing points to this file",
      `No file in this skill, and no other skill or doc, mentions \`${file.path}\`.`,
      { file: file.path },
    );
  }
}

function registryChecks(
  findings: Findings,
  scan: ScanResult,
  skills: SkillNode[],
  options: AuditOptions,
): void {
  const { facts } = scan;
  const folders = new Set(skills.map((skill) => skill.name));
  const hubSkills = new Set(facts.hubSkillIds);
  syncListChecks(findings, scan, folders);
  if (!facts.registryFound) return;
  const registryId = "doc:REGISTRY.md";

  for (const row of facts.registrySkills) {
    if (row.folder === null || !folders.has(row.folder)) {
      findings.add(
        "registry-stale-row",
        "error",
        registryId,
        row.label,
        "Registry lists a skill that is not on disk",
        `The row for \`${row.label}\` has no matching folder in the shared skills folder.`,
        { file: "REGISTRY.md", line: row.line },
      );
    }
  }

  for (const skill of skills) {
    if (!hubSkills.has(skill.id)) continue;
    if (isBundledSetupSkill(skill, scan.roots.home)) continue;
    if (!skill.registry) {
      findings.add(
        "registry-missing-row",
        "warning",
        skill.id,
        "",
        "Not listed in REGISTRY.md",
        "The skills table has no row for this folder.",
      );
      continue;
    }
    const saysUserInvoked = /user-invoked only/i.test(skill.registry.notes);
    if (saysUserInvoked && !skill.userInvoked) {
      findings.add(
        "registry-invocation",
        "warning",
        skill.id,
        "registry-only",
        "Registry says it loads only when invoked; SKILL.md does not",
        "`disable-model-invocation: true` is missing from the frontmatter.",
        { file: "SKILL.md", line: 1 },
      );
    } else if (!saysUserInvoked && skill.userInvoked) {
      findings.add(
        "registry-invocation",
        "info",
        skill.id,
        "skill-only",
        "Loads only when invoked, but the registry does not say so",
        "The skill sets `disable-model-invocation`. Its registry row has no “user-invoked only” note.",
      );
    }
    if (facts.syncListFound && options.syncNote.test(skill.registry.notes) && !skill.macSynced) {
      findings.add(
        "mac-sync-mismatch",
        "warning",
        skill.id,
        "registry-only",
        `Registry says ${options.syncNoteText}, .mac-sync does not list it`,
        "Add the skill to `skills/.mac-sync` or correct the registry note.",
      );
    }
  }
}

function syncListChecks(findings: Findings, scan: ScanResult, folders: ReadonlySet<string>): void {
  for (const entry of scan.facts.macSync) {
    if (!folders.has(entry.name)) {
      findings.add(
        "mac-sync-unknown",
        "error",
        "doc:.mac-sync",
        entry.name,
        "Sync list names a skill that is not on disk",
        `\`${entry.name}\` has no folder in the shared skills folder.`,
        { file: ".mac-sync", line: entry.line },
      );
    }
  }
}

function providerChecks(
  findings: Findings,
  scan: ScanResult,
  skills: SkillNode[],
  options: AuditOptions,
): void {
  const { facts } = scan;
  const sharedIds = new Set(facts.sharedSkillIds);
  for (const config of facts.unreadableConfigs) {
    findings.add(
      "unreadable-config",
      "error",
      `provider:${config.provider}`,
      config.file,
      "Config file could not be read",
      `${config.reason} Until \`${config.file}\` is fixed, what ${PROVIDER_NAMES[config.provider]} gets from it is unknown.`,
    );
  }
  for (const node of scan.nodes) {
    if (node.kind !== "provider") continue;
    const unknown = facts.unreadableConfigs
      .filter((config) => config.provider === node.provider)
      .flatMap((config) => config.affects);
    for (const wiring of node.wiring) {
      const coveredPerSkill = node.provider === "claude" && wiring.label === "Skills";
      if (wiring.ok || coveredPerSkill || unknown.includes(wiring.label)) continue;
      findings.add(
        "provider-wiring",
        "error",
        node.id,
        wiring.label,
        `${wiring.label} are not wired up`,
        wiring.detail,
      );
    }
  }

  const shared = new Set(
    skills.filter((skill) => sharedIds.has(skill.id)).map((skill) => skill.name),
  );
  const hubIds = new Set(facts.hubSkillIds);
  const hasHubSkills = skills.some(
    (skill) => hubIds.has(skill.id) && !isBundledSetupSkill(skill, scan.roots.home),
  );
  for (const [provider, entries] of Object.entries(facts.providerSkills)) {
    const name = PROVIDER_NAMES[provider as keyof typeof PROVIDER_NAMES];
    for (const entry of entries) {
      if (entry.isLink && entry.target === null) {
        findings.add(
          `${provider}-dangling-link`,
          "error",
          `provider:${provider}`,
          entry.name,
          "Dangling skill link",
          `${entry.shown} is a link whose target is gone.`,
        );
      } else if (hasHubSkills && !shared.has(entry.name)) {
        findings.add(
          `${provider}-only-skill`,
          "info",
          `provider:${provider}`,
          entry.name,
          "Entry outside the shared skills",
          `${entry.shown} has no counterpart in the shared skills folder. Only ${name} loads it.`,
        );
      }
    }
  }

  const { core } = options;
  const claudeSkills = scan.plan.ownSkillDirs.claude;
  for (const skill of skills) {
    if (!sharedIds.has(skill.id)) continue;
    const bundled = isBundledSetupSkill(skill, scan.roots.home);
    if (!bundled && core.has("claude") && skill.visibility.claude === "missing" && claudeSkills) {
      findings.add(
        "claude-link-missing",
        "warning",
        skill.id,
        "",
        "Not linked into Claude Code",
        `${tildePath(path.join(claudeSkills, skill.name), scan.roots.home)} should link to this folder (a junction on Windows, a symlink elsewhere).`,
      );
    }
    if (!bundled && core.has("antigravity") && skill.visibility.antigravity === "missing") {
      findings.add(
        "antigravity-missing",
        "warning",
        skill.id,
        "",
        "Antigravity does not see this skill",
        "No folder Antigravity reads, nor any listed in ~/.gemini/config/skills.json, holds it as a real folder. Antigravity skips linked folders.",
      );
    }
    if (!core.has("claude") || !core.has("codex")) continue;
    const codexImplicit = facts.codexImplicit[skill.name] ?? null;
    if (skill.userInvoked && codexImplicit !== false) {
      findings.add(
        "invocation-mismatch",
        "warning",
        skill.id,
        "codex-auto",
        "Loads only when invoked in Claude, on its own in Codex",
        "SKILL.md sets `disable-model-invocation`. `agents/openai.yaml` does not set `policy.allow_implicit_invocation: false`.",
        { file: "agents/openai.yaml" },
      );
    } else if (!skill.userInvoked && codexImplicit === false) {
      findings.add(
        "invocation-mismatch",
        "warning",
        skill.id,
        "claude-auto",
        "Loads only when invoked in Codex, on its own in Claude",
        "`agents/openai.yaml` turns implicit invocation off. SKILL.md does not set `disable-model-invocation: true`.",
        { file: "SKILL.md", line: 1 },
      );
    }
  }

  for (const shadow of facts.shadowed) {
    const user = scan.nodes.find((node) => node.id === shadow.other);
    findings.add(
      "skill-shadowed",
      "info",
      shadow.nodeId,
      shadow.provider,
      `Shadows a user skill in ${PROVIDER_NAMES[shadow.provider]}`,
      `${PROVIDER_NAMES[shadow.provider]} also loads ${user?.name ?? "a user skill"} of the same name from your own skills. Only one of them loads in this project.`,
    );
  }

  for (const clash of facts.nameClashes) {
    if (
      clash.name === "skill-atlas-setup" &&
      existsSync(path.join(clash.firstPath, ".skill-atlas-install.json"))
    ) {
      continue;
    }
    findings.add(
      "skill-name-clash",
      "info",
      clash.nodeId,
      clash.rootId,
      `Another skill is also named ${clash.name}`,
      `${tildePath(clash.firstPath, scan.roots.home)} has the same name. A provider that reads both folders loads only one of them.`,
    );
  }
}

function mcpChecks(
  findings: Findings,
  scan: ScanResult,
  serversUnknown: boolean,
  options: AuditOptions,
): void {
  const present = [...options.core].filter((provider) => scan.facts.mcpConfigs[provider]);
  for (const node of scan.nodes) {
    if (node.kind !== "mcp") continue;
    if (!node.registry && scan.facts.registryFound) {
      findings.add(
        "mcp-unregistered",
        "warning",
        node.id,
        "",
        "Not listed in REGISTRY.md",
        "A provider config registers this server. The MCP table has no row for it.",
      );
    }
    if (node.registeredIn.length === 0) {
      if (serversUnknown) continue;
      findings.add(
        "mcp-not-configured",
        "info",
        node.id,
        "",
        "No provider config registers it",
        node.registry
          ? `The registry gives its location as ${node.registry.location}.`
          : "It appears only in the registry.",
      );
      continue;
    }
    const missing = present.filter((provider) => !node.registeredIn.includes(provider));
    const has = present.filter((provider) => node.registeredIn.includes(provider));
    if (missing.length > 0 && has.length > 0) {
      findings.add(
        "mcp-uneven",
        "info",
        node.id,
        missing.join(","),
        "Registered in some providers only",
        `${has.map((id) => PROVIDER_NAMES[id]).join(" and ")} have it. ${missing.map((id) => PROVIDER_NAMES[id]).join(" and ")} ${missing.length === 1 ? "does" : "do"} not.`,
      );
    }
  }
}

/** Hints for a setup that works but reads better with a little configuration. */
function setupHints(
  findings: Findings,
  scan: ScanResult,
  skills: SkillNode[],
  options: AuditOptions,
): void {
  // A finding needs a node; the first provider stands in for the setup as a whole.
  const anchor = scan.nodes.find((node) => node.kind === "provider") ?? scan.nodes[0];
  if (!anchor) return;
  const error = options.configError;
  if (error) {
    const fields = error.issues.map((issue) => (issue.path === "" ? "the file" : issue.path));
    const fallback =
      error.status === "unsupported"
        ? error.usingDefaults
          ? "Made by a newer Skill Atlas. Skill Atlas uses defaults until updated."
          : "Made by a newer Skill Atlas. Skill Atlas keeps the last settings that worked until updated."
        : error.usingDefaults
          ? "Skill Atlas uses defaults until it is fixed or reset."
          : "Skill Atlas keeps the last settings that worked until it is fixed or reset.";
    findings.add(
      "setup-config-invalid",
      "info",
      anchor.id,
      "",
      error.status === "unsupported"
        ? "config.json is from a newer version"
        : "config.json has problems",
      `${error.file} cannot be used as written (${[...new Set(fields)].join(", ")}). ${fallback}`,
    );
  }
  if (skills.length > UNGROUPED_HINT_AT && skills.every((skill) => skill.group === null)) {
    findings.add(
      "setup-ungrouped-skills",
      "info",
      anchor.id,
      "",
      `${skills.length} skills and no groups`,
      "Group skills in config.json (`groups`), a REGISTRY.md Group column, or `metadata.group` in each SKILL.md, so the map draws them in frames.",
    );
  }
}

export function audit(scan: ScanResult, options: AuditOptions = scan.plan.audit): RawFinding[] {
  const findings = new Findings(options.disabled);
  const skills = scan.nodes.filter((node): node is SkillNode => node.kind === "skill");
  const bundledIds = new Set(
    skills.filter((skill) => isBundledSetupSkill(skill, scan.roots.home)).map((skill) => skill.id),
  );
  const userSkills = skills.filter((skill) => !bundledIds.has(skill.id));
  // With a config unread, "no provider has this server" would be a guess.
  const serversUnknown = scan.facts.unreadableConfigs.some((config) =>
    config.affects.includes("MCP servers"),
  );
  for (const ref of scan.facts.brokenRefs) {
    if (ref.kind === "unknown-mcp" && serversUnknown) continue;
    if (ref.kind === "missing-path" && bundledIds.has(ref.nodeId)) continue;
    brokenRef(findings, ref);
  }
  for (const skill of skills) {
    skillStructure(findings, skill, options);
    orphanFiles(findings, skill, scan);
  }
  registryChecks(findings, scan, skills, options);
  providerChecks(findings, scan, skills, options);
  mcpChecks(findings, scan, serversUnknown, options);
  setupHints(findings, scan, userSkills, options);
  return findings.list();
}
