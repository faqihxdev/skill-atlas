import { providerIdSchema } from "../../../shared/atlas.ts";

/**
 * The IDs `RESERVED_WORKSPACE_IDS` in `src/shared/config.ts` holds. Importing that module would
 * bring every config schema into the startup bundle, and the server refuses a reserved ID anyway.
 */
const RESERVED: ReadonlySet<string> = new Set([
  "global",
  "hub",
  "config",
  ...providerIdSchema.options,
]);

/** A workspace ID from a folder's name: lower case, dashes, unique among `taken`. */
export function workspaceId(name: string, taken: ReadonlySet<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "project";
  const safe = RESERVED.has(base) || /^root-\d+$/.test(base) ? `${base}-project` : base;
  let id = safe;
  for (let n = 2; taken.has(id); n += 1) id = `${safe}-${n}`;
  return id;
}
