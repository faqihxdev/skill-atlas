import { hasFiles, type AtlasNode, type Finding } from "../../../shared/atlas.ts";
import type { AtlasIndex, Link } from "./atlasIndex.ts";
import {
  kindLabel,
  loadingLabel,
  nodePath,
  plural,
  PROVIDER_LABEL,
  VISIBILITY_LABEL,
} from "./format.ts";

function absoluteFile(node: AtlasNode, file: string | null): string | null {
  if (!file || !hasFiles(node)) return nodePath(node);
  return node.files.find((candidate) => candidate.path === file)?.abs ?? nodePath(node);
}

function findingLine(index: AtlasIndex, finding: Finding): string {
  const node = index.nodes.get(finding.nodeId);
  const where = node ? absoluteFile(node, finding.file) : null;
  const location = where ? ` (${where}${finding.line ? `:${finding.line}` : ""})` : "";
  return `- [${finding.severity}] ${finding.title}: ${finding.detail}${location}`;
}

function linkNames(index: AtlasIndex, links: Link[]): string {
  return links
    .map((link) => index.nodes.get(link.nodeId)?.name ?? link.nodeId)
    .sort()
    .join(", ");
}

/** Context for one node, written to be pasted into a chat with an agent. */
export function nodePrompt(index: AtlasIndex, node: AtlasNode): string {
  const lines: string[] = [];
  lines.push(
    `I'm auditing my agent setup. This is about the ${kindLabel(node).toLowerCase()} \`${node.name}\`.`,
  );
  lines.push("");

  const where = nodePath(node);
  if (where) lines.push(`Path: ${where}`);

  if (node.kind === "skill") {
    lines.push(`Loading: ${loadingLabel(node)}`);
    const seen = Object.entries(node.visibility)
      .map(([provider, visibility]) => {
        const label = PROVIDER_LABEL[provider as keyof typeof PROVIDER_LABEL];
        return `${label}: ${VISIBILITY_LABEL[visibility].toLowerCase()}`;
      })
      .join("; ");
    if (seen) lines.push(`Providers: ${seen}`);
    lines.push("", "Files:");
    for (const file of node.files.slice(0, 40)) {
      lines.push(
        `- ${file.abs}${file.lines === null || file.lines === 0 ? "" : ` (${plural(file.lines, "line")})`}`,
      );
    }
    if (node.files.length > 40) lines.push(`- and ${node.files.length - 40} more`);
  }

  const uses = (index.outgoing.get(node.id) ?? []).filter((link) => !link.kinds.includes("lists"));
  const usedBy = (index.incoming.get(node.id) ?? []).filter(
    (link) =>
      !link.kinds.some((kind) => kind === "lists" || kind === "loads" || kind === "registers"),
  );
  if (uses.length > 0) lines.push("", `It refers to: ${linkNames(index, uses)}`);
  if (usedBy.length > 0) lines.push(`Referred to by: ${linkNames(index, usedBy)}`);

  const findings = index.openFindings.get(node.id) ?? [];
  if (findings.length > 0) {
    lines.push("", "Open findings from Skill Atlas:");
    for (const finding of findings) lines.push(findingLine(index, finding));
  }

  lines.push("", "Read the files above before answering.", "");
  return lines.join("\n");
}

export function findingsPrompt(index: AtlasIndex, findings: Finding[]): string {
  const lines = [
    "I'm auditing my agent setup with Skill Atlas. It reports these findings:",
    "",
    ...findings.map((finding) => {
      const node = index.nodes.get(finding.nodeId);
      return `${findingLine(index, finding)}${node ? ` in ${node.name}` : ""}`;
    }),
    "",
    "Read the files involved before answering.",
    "",
  ];
  return lines.join("\n");
}

/** What Chat is asked when a person lets the in-app agent set Skill Atlas up. */
export const CHAT_SETUP_PROMPT =
  "Find where my agent skills, instruction files and MCP configs live on this PC and propose a Skill Atlas config.";
