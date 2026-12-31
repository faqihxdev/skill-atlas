import type { AtlasNode, Finding } from "../../../shared/atlas.ts";

interface FindingLabels {
  /** The detail as plain words, without code marks or a closing full stop. */
  detail: string;
  /** The file and line, short where the item already names the file; null when neither adds anything. */
  location: string | null;
  /** Full name of the button that opens the finding. */
  open: string;
  verb: "Dismiss" | "Bring back";
  /** Where the finding is, in words: its item, file and line. */
  where: string;
}

/** What a finding's row says to a screen reader and beside its title. */
export function findingLabels(node: AtlasNode | undefined, finding: Finding): FindingLabels {
  const { file, line } = finding;
  const sameFile =
    node?.kind === "doc" && file !== null && (file === node.name || node.name.endsWith(`/${file}`));
  const lineOnly = line ? `line ${line}` : null;
  const location = file ? (sameFile ? lineOnly : `${file}${line ? `:${line}` : ""}`) : null;
  const spoken = file ? (sameFile ? lineOnly : `${file}${line ? ` line ${line}` : ""}`) : null;
  const where = [node?.name, spoken].filter(Boolean).join(", ");
  const detail = finding.detail.replaceAll("`", "").replace(/\.$/, "");
  return {
    detail,
    location,
    open: `${finding.title}: ${detail}${finding.dismissed ? " (dismissed)" : ""}, ${where}`,
    verb: finding.dismissed ? "Bring back" : "Dismiss",
    where,
  };
}
