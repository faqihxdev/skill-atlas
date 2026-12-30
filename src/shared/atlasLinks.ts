/** Links in a chat message name an atlas node, and optionally one of its files and a line or section. */
export const ATLAS_SCHEME = "atlas:";

export interface AtlasLink {
  nodeId: string;
  path: string | null;
  line: number | null;
  section?: string | null;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Spaces and brackets would end a Markdown link destination early, and `#` starts the fragment. */
function encode(text: string): string {
  return encodeURI(text).replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("#", "%23");
}

export function atlasHref(link: AtlasLink): string {
  const path = link.path === null ? "" : `/${encode(link.path)}`;
  const fragment =
    link.line !== null
      ? `#L${link.line}`
      : link.section
        ? `#${encode(link.section.replace(/^#/, ""))}`
        : "";
  return `${ATLAS_SCHEME}${encode(link.nodeId)}${path}${fragment}`;
}

/**
 * Reads `atlas:<nodeId>[/<path>][#L<line>|#<section>]`. Node IDs can hold slashes
 * (`doc:notes/x.md`), so the longest prefix that `isNode` knows wins and the rest is the path.
 */
export function parseAtlasHref(href: string, isNode: (id: string) => boolean): AtlasLink | null {
  if (!href.toLowerCase().startsWith(ATLAS_SCHEME)) return null;
  let rest = href.slice(ATLAS_SCHEME.length).trim();
  let line: number | null = null;
  let section: string | null = null;
  const hash = rest.indexOf("#");
  if (hash !== -1) {
    const fragment = rest.slice(hash + 1).trim();
    const match = /^L(\d{1,7})(?:-L?\d+)?$/i.exec(fragment);
    if (match?.[1]) {
      line = Number(match[1]);
    } else if (fragment.length > 0) {
      section = decode(fragment);
    }
    rest = rest.slice(0, hash);
  }
  const target = decode(rest).replaceAll("\\", "/");
  for (let cut = target.length; cut > 0; cut = target.lastIndexOf("/", cut - 1)) {
    const nodeId = target.slice(0, cut);
    if (!isNode(nodeId)) continue;
    const path = target.slice(cut + 1).replace(/^\.\//, "");
    return {
      nodeId,
      path: path === "" ? null : path,
      line: line !== null && line > 0 ? line : null,
      ...(section ? { section } : {}),
    };
  }
  return null;
}
