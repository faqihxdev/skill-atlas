import type { ProviderId, Severity } from "../../../shared/atlas.ts";
import type { FindingFilter } from "../../shared/state/ui.ts";
import {
  countBySeverity,
  countProblems,
  isEmptyAtlas,
  type AtlasIndex,
} from "../../shared/utils/atlasIndex.ts";
import { GROUP_SKILLS_PROMPT, SETUP_REVIEW_PROMPT } from "../../shared/utils/agents.ts";
import { formatNumber, PROVIDER_LABEL } from "../../shared/utils/format.ts";

const MAX_STARTERS = 3;

const SEVERITY_NOUN: Record<Severity, string> = {
  error: "error",
  warning: "warning",
  info: "note",
};

function nodePrompts(index: AtlasIndex, nodeId: string): string[] {
  const node = index.nodes.get(nodeId);
  if (!node) return [];
  if (node.kind === "provider") {
    return [`What is broken, hidden, or unlinked for ${node.name}?`];
  }
  const findings = index.openFindings.get(node.id)?.length ?? 0;
  const fix =
    findings === 0
      ? []
      : [
          findings === 1
            ? `Explain the finding on ${node.name} and how to fix it`
            : `Explain the findings on ${node.name} and how to fix them`,
        ];
  switch (node.kind) {
    case "mcp":
      return [
        ...fix,
        `Which skills use ${node.name}? Highlight them`,
        `Which providers register ${node.name}?`,
      ];
    case "tool":
      return [...fix, `Which skills invoke ${node.name}? Highlight them`];
    case "skill":
    case "doc":
      return [...fix, `Explain ${node.name} and what links to it`];
  }
}

function severityPrompt(index: AtlasIndex, severity: Severity): string[] {
  const open = index.atlas.findings.filter((finding) => !finding.dismissed);
  const count = countBySeverity(open)[severity];
  if (count === 0) return [];
  const noun = SEVERITY_NOUN[severity];
  return count === 1
    ? [`Explain the ${noun} and how to fix it`]
    : [`Summarize the ${formatNumber(count)} ${noun}s and which to fix first`];
}

/** Up to three first questions for an empty Chat, led by what the owner is looking at. */
export function starterPrompts(
  index: AtlasIndex,
  view: { selectedId: string | null; lens: ProviderId | null; findingFilter: FindingFilter },
): string[] {
  if (isEmptyAtlas(index.atlas.nodes)) return [];
  const prompts: string[] = [];
  // A setup hint leads while nothing is selected; dismissing its note takes the starter away.
  const setup = index.atlas.findings.filter(
    (finding) => finding.rule.startsWith("setup-") && !finding.dismissed,
  );
  if (view.selectedId === null && setup.length > 0) {
    if (setup.some((finding) => finding.rule === "setup-ungrouped-skills")) {
      prompts.push(GROUP_SKILLS_PROMPT);
    }
    prompts.push(SETUP_REVIEW_PROMPT);
  }
  if (view.selectedId !== null && index.nodes.has(view.selectedId)) {
    prompts.push(...nodePrompts(index, view.selectedId));
  } else {
    if (view.findingFilter !== "all") prompts.push(...severityPrompt(index, view.findingFilter));
    if (view.lens !== null) {
      prompts.push(`What is broken, hidden, or unlinked for ${PROVIDER_LABEL[view.lens]}?`);
    }
  }
  if (countProblems(index) > 0) prompts.push("Highlight everything with errors or warnings");
  if (index.atlas.nodes.some((node) => node.kind === "mcp")) {
    prompts.push("Which skills use MCP servers? Highlight them");
  }
  prompts.push("Give me an overview of how this setup is wired");
  return prompts.slice(0, MAX_STARTERS);
}
