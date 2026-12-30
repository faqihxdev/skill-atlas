const NO_GROUP = new Set(["", "-", "–", "—"]);

/** "Coding workflow / Build" names a group and a sub-group; "Coding workflow" a group alone. */
export function groupParts(cell: string): { group: string | null; subgroup: string | null } {
  const text = cell.replaceAll("`", "").trim();
  if (NO_GROUP.has(text)) return { group: null, subgroup: null };
  const slash = text.indexOf("/");
  const group = (slash === -1 ? text : text.slice(0, slash)).trim();
  const subgroup = slash === -1 ? "" : text.slice(slash + 1).trim();
  if (NO_GROUP.has(group)) return { group: null, subgroup: null };
  return { group, subgroup: NO_GROUP.has(subgroup) ? null : subgroup };
}
