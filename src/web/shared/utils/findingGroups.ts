import type { Finding, Severity } from "../../../shared/atlas.ts";

export type FindingFilterKind = Severity | "all";

export interface FindingGroup {
  /** Stable while the check keeps firing, so a group keeps its folded state across dismissals. */
  key: string;
  severity: Severity;
  title: string;
  findings: Finding[];
}

const SEVERITY_ORDER: Record<Severity, number> = { error: 0, warning: 1, info: 2 };

export function findingGroupKey(finding: Finding): string {
  return `${finding.severity}|${finding.rule}|${finding.title}`;
}

/**
 * Groups findings by the check that raised them. A check that words its title differently for
 * different cases (such as a missing name and a mismatched one) gives one group per wording, so
 * every row in a group shares its title and severity. Groups run errors first, then warnings, then
 * notes, each where its check first comes up in `scanOrder`, so a group holds its place while its
 * findings are dismissed one by one. Rows keep their order inside a group.
 */
export function groupFindings(
  findings: readonly Finding[],
  scanOrder: readonly Finding[] = findings,
): FindingGroup[] {
  const rank = new Map<string, number>();
  for (const finding of [...scanOrder, ...findings]) {
    const key = findingGroupKey(finding);
    if (!rank.has(key)) rank.set(key, rank.size);
  }
  const groups = new Map<string, FindingGroup>();
  for (const finding of findings) {
    const key = findingGroupKey(finding);
    const group = groups.get(key);
    if (group) group.findings.push(finding);
    else {
      groups.set(key, {
        key,
        severity: finding.severity,
        title: finding.title,
        findings: [finding],
      });
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (rank.get(a.key) ?? 0) - (rank.get(b.key) ?? 0),
  );
}

/** Open findings in the exact display order of the Audit summary for the active severity filter. */
export function orderedSummaryFindings(
  allFindings: readonly Finding[],
  filter: FindingFilterKind,
): Finding[] {
  const open = allFindings.filter((finding) => !finding.dismissed);
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const finding of open) counts[finding.severity] += 1;
  const activeLevels = (["error", "warning", "info"] as const).filter((level) => counts[level] > 0);
  const effectiveFilter =
    activeLevels.length >= 2 && filter !== "all" && counts[filter] > 0 ? filter : "all";
  const shown = open.filter(
    (finding) => effectiveFilter === "all" || finding.severity === effectiveFilter,
  );
  return groupFindings(shown, allFindings).flatMap((group) => group.findings);
}
