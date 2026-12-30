import type { AtlasNode, SkillNode } from "../../../shared/atlas.ts";

/** The key and React Flow id of the group for skills nothing gives a group. */
const UNGROUPED_ID = "group:";

interface Subgroup {
  /** Null in a group that has no sub-groups. */
  name: string | null;
  ids: string[];
}

export interface SkillGroup {
  /** React Flow node id of the frame, and the key its folded state is kept under. */
  id: string;
  name: string;
  subgroups: Subgroup[];
  /** Every skill in the group, in order. */
  ids: string[];
}

export interface SkillLane {
  /** At least one skill has a group, so groups are drawn as frames. */
  framed: boolean;
  groups: SkillGroup[];
}

function groupOrder(a: SkillNode, b: SkillNode): number {
  // A registry row with no group still keeps its place among the rows.
  const at = a.group?.order ?? a.registry?.order ?? Number.POSITIVE_INFINITY;
  const bt = b.group?.order ?? b.registry?.order ?? Number.POSITIVE_INFINITY;
  return at === bt ? a.name.localeCompare(b.name) : at - bt;
}

/**
 * Sorts skills into their groups and sub-groups. Groups, sub-groups and skills keep the order in
 * which the registry, then config.json, first names them; skills with no order follow by name.
 * Names match without regard to case and show as first written. Skills with no group go last,
 * under "Ungrouped", and a group's skills with no sub-group go last in it, under "Other". When no
 * skill has a group, the lane holds one group with every skill and draws no frame.
 */
export function groupSkills(nodes: readonly AtlasNode[]): SkillLane {
  const skills = nodes.filter((node): node is SkillNode => node.kind === "skill").sort(groupOrder);
  const framed = skills.some((skill) => skill.group);
  const groups = new Map<string, { name: string; subgroups: Map<string, Subgroup> }>();
  for (const skill of skills) {
    const group = framed ? (skill.group?.name ?? null) : null;
    const id = group === null ? UNGROUPED_ID : `group:${group.toLowerCase()}`;
    let entry = groups.get(id);
    if (!entry) {
      entry = { name: group ?? "Ungrouped", subgroups: new Map() };
      groups.set(id, entry);
    }
    const subgroup = group === null ? null : (skill.group?.subgroup ?? null);
    const key = subgroup?.toLowerCase() ?? "";
    let bucket = entry.subgroups.get(key);
    if (!bucket) {
      bucket = { name: subgroup, ids: [] };
      entry.subgroups.set(key, bucket);
    }
    bucket.ids.push(skill.id);
  }

  const ordered = [...groups].sort(
    ([a], [b]) => Number(a === UNGROUPED_ID) - Number(b === UNGROUPED_ID),
  );
  return {
    framed,
    groups: ordered.map(([id, { name, subgroups }]) => {
      const named = [...subgroups.values()].filter((bucket) => bucket.name !== null);
      const loose = subgroups.get("");
      const list =
        named.length === 0
          ? [...subgroups.values()]
          : [...named, ...(loose ? [{ name: "Other", ids: loose.ids }] : [])];
      return { id, name, subgroups: list, ids: list.flatMap((bucket) => bucket.ids) };
    }),
  };
}
