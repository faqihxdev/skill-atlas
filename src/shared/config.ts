import * as z from "zod/mini";
import { AGENT_BACKEND_IDS, CHAT_MODEL_NAME, providerIdSchema } from "./atlas.ts";

const MAX_PATHS = 32;

/** IDs a workspace cannot take, because node IDs and the scope switcher already use them. */
export const RESERVED_WORKSPACE_IDS: ReadonlySet<string> = new Set([
  "global",
  "hub",
  "config",
  ...providerIdSchema.options,
]);

/** Absolute or `~/`-relative; resolved on the server. A relative path has no clear base. */
const pathString = z.string().check(
  z.minLength(1),
  z.maxLength(1024),
  z.refine((value) => !value.includes("\u0000"), "Path holds a NUL character"),
  z.refine(
    (value) => value === "~" || /^~[\\/]/.test(value) || /^(?:[A-Za-z]:[\\/]|[\\/])/.test(value),
    "Use an absolute path or one that starts with ~/",
  ),
);
const pathList = z.array(pathString).check(z.maxLength(MAX_PATHS));
const groupLabel = z.string().check(z.trim(), z.minLength(1), z.maxLength(120));
const ruleId = z.string().check(z.regex(/^[a-z0-9][a-z0-9-]{0,63}$/));
export const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const workspaceId = z.string().check(
  z.regex(WORKSPACE_ID),
  z.refine(
    (id) => !RESERVED_WORKSPACE_IDS.has(id) && !/^root-\d+$/.test(id),
    "That ID is reserved",
  ),
);

const providerOverrideSchema = z.strictObject({
  enabled: z.optional(z.enum(["auto", "on", "off"])),
  /** Takes part in the checks that compare providers with each other. */
  core: z.optional(z.boolean()),
  /** The folder that holds the provider's own config, when its environment variable is not seen. */
  home: z.optional(pathString),
});

const workspaceSchema = z.strictObject({
  id: workspaceId,
  path: pathString,
  name: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(80))),
});

export const configSchema = z.strictObject({
  $schema: z.optional(z.string().check(z.maxLength(200))),
  version: z.literal(1),
  roots: z.optional(
    z.strictObject({
      /** The shared folder with AGENTS.md and skills/; null turns it off. Default `~/.agents`. */
      hub: z.optional(z.nullable(pathString)),
      /** More skill folders, read before the hub's. */
      skills: z.optional(pathList),
      tools: z.optional(pathList),
      notes: z.optional(pathList),
      registry: z.optional(z.nullable(pathString)),
      syncList: z.optional(z.nullable(pathString)),
      /**
       * Whether a skill found only in a provider's own skills folder is a node on the map. `auto`
       * includes them when there is no hub skills folder.
       */
      providerSkills: z.optional(z.enum(["auto", "include", "exclude"])),
    }),
  ),
  workspaces: z.optional(
    z.array(workspaceSchema).check(
      z.maxLength(50),
      z.refine(
        (list) => new Set(list.map((workspace) => workspace.id)).size === list.length,
        "Workspace IDs must be unique",
      ),
    ),
  ),
  providers: z.optional(z.partialRecord(providerIdSchema, providerOverrideSchema)),
  /** Skill folder name, or a prefix ending in `*`, to "Group" or "Group / Sub-group". */
  groups: z.optional(z.record(z.string().check(z.regex(/^[^\s/\\*]{1,100}\*?$/)), groupLabel)),
  audit: z.optional(
    z.strictObject({
      disabledRules: z.optional(z.array(ruleId).check(z.maxLength(100))),
      thresholds: z.optional(
        z.strictObject({
          descriptionChars: z.optional(z.int().check(z.gte(64), z.lte(8192))),
          skillLines: z.optional(z.int().check(z.gte(50), z.lte(10_000))),
        }),
      ),
      syncList: z.optional(
        z.strictObject({
          /** Registry note that claims a skill is synced. */
          notePattern: z.optional(z.string().check(z.minLength(1), z.maxLength(80))),
        }),
      ),
    }),
  ),
  chat: z.optional(
    z.strictObject({
      /** The CLI a new chat starts on; without it, the first one installed. */
      backend: z.optional(z.enum(AGENT_BACKEND_IDS)),
      /** The model for `backend`, or for Claude Code when no backend is set. */
      model: z.optional(z.string().check(z.regex(CHAT_MODEL_NAME))),
      /** Set only through the file or the narrow CLI-path route, never a general config patch. */
      cliPaths: z.optional(z.partialRecord(z.enum(AGENT_BACKEND_IDS), pathString)),
    }),
  ),
  preferences: z.optional(
    z.strictObject({
      defaultWorkspace: z.optional(
        z.string().check(z.regex(/^(?:global|[a-z0-9][a-z0-9-]{0,39})$/)),
      ),
    }),
  ),
});
export type AtlasConfig = z.infer<typeof configSchema>;

export const EMPTY_CONFIG: AtlasConfig = { version: 1 };

/** The JSON Schema editors use to check and complete a hand-edited config.json. */
export function configJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(configSchema, { io: "input" }) as Record<string, unknown>;
}
