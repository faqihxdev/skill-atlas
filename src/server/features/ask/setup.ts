import crypto from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AGENT_BACKEND_IDS,
  CHAT_MODEL_NAME,
  type AgentBackendId,
  type ChatAction,
  type ChatBackendInfo,
} from "../../../shared/atlas.ts";
import { RESERVED_WORKSPACE_IDS, WORKSPACE_ID } from "../../../shared/config.ts";
import { RULE_IDS } from "../../../shared/rules.ts";
import { isInside, pathForms, samePath, tildePath } from "../../shared/files.ts";
import type { Roots } from "../../shared/model.ts";
import { BACKENDS } from "./adapters/types.ts";
import type { AskSources } from "./context.ts";
import type { SetupTools } from "./mcpBridge.ts";

const MAX_PROPOSALS = 20;
const PROPOSAL_TTL_MS = 60 * 60_000;

type ProposeConfig = Extract<ChatAction, { type: "propose_config" }>;

const rootPath = z.string().min(1).max(400);
const workspaceId = z
  .string()
  .regex(WORKSPACE_ID)
  .refine((id) => !RESERVED_WORKSPACE_IDS.has(id) && !/^root-\d+$/.test(id), "That ID is reserved");
const changesSchema = z.strictObject({
  roots: z
    .strictObject({
      hub: z.union([rootPath, z.null()]).optional(),
      skills: z.array(rootPath).max(20).optional(),
      notes: z.array(rootPath).max(20).optional(),
      tools: z.array(rootPath).max(20).optional(),
    })
    .optional(),
  /** Added, or replaced when the ID is taken; other workspaces stay. */
  workspaces: z
    .array(
      z.strictObject({
        id: workspaceId,
        path: rootPath,
        name: z.string().trim().min(1).max(80).optional(),
      }),
    )
    .min(1)
    .max(10)
    .optional(),
  /** Merged into `groups`; null takes a folder or prefix out. */
  groups: z
    .record(
      z.string().regex(/^[^\s/\\*]{1,100}\*?$/),
      z.union([z.string().trim().min(1).max(120), z.null()]),
    )
    .optional(),
  audit: z
    .strictObject({
      /** Replaces the list; empty turns every check back on. */
      disabledRules: z.array(z.string().max(64)).max(100),
    })
    .optional(),
  chat: z
    .strictObject({
      backend: z.enum(AGENT_BACKEND_IDS).optional(),
      model: z.union([z.string().regex(CHAT_MODEL_NAME), z.null()]).optional(),
    })
    .optional(),
});
export type ConfigChanges = z.infer<typeof changesSchema>;

export interface Proposal {
  changes: ConfigChanges;
  why: string;
  /** The config the agent saw. It applies to that one only, so it cannot undo a later change. */
  baseEtag: string;
  createdAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The config document with a proposal applied. Unlike a merge patch it can set `roots.hub` to
 * null, which turns the hub off.
 */
export function applyChanges(
  doc: Record<string, unknown>,
  changes: ConfigChanges,
): Record<string, unknown> {
  const next = structuredClone(doc);
  const section = (key: string): Record<string, unknown> => {
    const value = next[key];
    const record = isRecord(value) ? value : {};
    next[key] = record;
    return record;
  };
  if (changes.roots) {
    const roots = section("roots");
    for (const [key, value] of Object.entries(changes.roots)) {
      if (value !== undefined) roots[key] = value;
    }
  }
  if (changes.workspaces) {
    const list = Array.isArray(next["workspaces"]) ? [...(next["workspaces"] as unknown[])] : [];
    for (const { id, path: where, name } of changes.workspaces) {
      const entry = { id, path: where, ...(name ? { name } : {}) };
      const at = list.findIndex((item) => isRecord(item) && item["id"] === id);
      if (at === -1) list.push(entry);
      else list[at] = entry;
    }
    next["workspaces"] = list;
  }
  if (changes.groups) {
    const groups = section("groups");
    for (const [key, label] of Object.entries(changes.groups)) {
      if (label === null) delete groups[key];
      else groups[key] = label;
    }
    if (Object.keys(groups).length === 0) delete next["groups"];
  }
  if (changes.audit) {
    const audit = section("audit");
    if (changes.audit.disabledRules.length === 0) delete audit["disabledRules"];
    else audit["disabledRules"] = changes.audit.disabledRules;
    if (Object.keys(audit).length === 0) delete next["audit"];
  }
  if (changes.chat) {
    const chat = section("chat");
    if (changes.chat.backend !== undefined) chat["backend"] = changes.chat.backend;
    if (changes.chat.model === null) delete chat["model"];
    else if (changes.chat.model !== undefined) chat["model"] = changes.chat.model;
    if (Object.keys(chat).length === 0) delete next["chat"];
  }
  return next;
}

/**
 * Proposals the agent made, kept in memory for the owner to accept. Nothing here writes a file:
 * applying one is the config store's job, behind its own checks.
 */
export class ProposalRegistry {
  private readonly proposals = new Map<string, Proposal>();

  add(changes: ConfigChanges, why: string, baseEtag: string): string {
    const now = Date.now();
    for (const [id, proposal] of this.proposals) {
      if (now - proposal.createdAt > PROPOSAL_TTL_MS) this.proposals.delete(id);
    }
    while (this.proposals.size >= MAX_PROPOSALS) {
      const oldest = this.proposals.keys().next().value;
      if (oldest === undefined) break;
      this.proposals.delete(oldest);
    }
    const id = crypto.randomBytes(6).toString("hex");
    this.proposals.set(id, { changes, why, baseEtag, createdAt: now });
    return id;
  }

  get(id: string): Readonly<Proposal> | null {
    const proposal = this.proposals.get(id);
    if (!proposal || Date.now() - proposal.createdAt > PROPOSAL_TTL_MS) return null;
    return proposal;
  }

  /** Removes a proposal for applying, so a second request for it finds nothing. */
  take(id: string): Proposal | null {
    const proposal = this.get(id);
    this.proposals.delete(id);
    return proposal;
  }

  /** Puts back a proposal whose apply failed, so the owner can try again. */
  restore(id: string, proposal: Proposal): void {
    this.proposals.set(id, proposal);
  }
}

/** Files and folders that hold sign-ins or keys. A root may not contain one. */
const SECRET_PLACES = [
  ".claude",
  ".claude.json",
  ".codex",
  ".gemini",
  ".cursor",
  ".config/opencode",
  ".local/share/opencode",
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".config/gh",
  ".netrc",
  ".npmrc",
  ".git-credentials",
];
/** Provider homes where only these subfolders are safe to read. */
const PROVIDER_HOMES = [".claude", ".codex", ".gemini", ".cursor", ".config/opencode"];
const PROVIDER_SAFE = new Set(["skills", "agents", "commands", "rules", "prompts"]);
/** Folders that hold nothing but secrets. */
const SECRET_ONLY = [
  ".ssh",
  ".aws",
  ".azure",
  ".gnupg",
  ".kube",
  ".docker",
  ".config/gcloud",
  ".config/gh",
  ".local/share/opencode",
];

function systemFolders(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === "win32") {
    const windir = env["SystemRoot"] ?? env["WINDIR"] ?? "C:\\Windows";
    return [
      windir,
      env["ProgramFiles"] ?? "C:\\Program Files",
      env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      env["ProgramData"] ?? "C:\\ProgramData",
    ];
  }
  return [
    "/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/var",
    "/System",
    "/private",
    "/Library",
    "/dev",
    "/proc",
  ];
}

/** A place no root may touch: its name under the home folder, and every path that leads to it. */
interface Place {
  name: string;
  forms: string[];
}

interface Protected {
  home: string[];
  dataDir: string[];
  secrets: Place[];
  secretOnly: Place[];
  providers: Place[];
  system: string[];
}

/** The places a root is checked against, as written and with links followed. */
async function protectedPlaces(
  home: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | null,
): Promise<Protected> {
  const inHome = (names: readonly string[]) =>
    Promise.all(
      names.map(async (name) => ({ name, forms: await pathForms(path.join(home, name)) })),
    );
  const [homeForms, dataForms, secrets, secretOnly, providers, system] = await Promise.all([
    pathForms(home),
    dataDir === null ? [] : pathForms(dataDir),
    inHome(SECRET_PLACES),
    inHome(SECRET_ONLY),
    inHome(PROVIDER_HOMES),
    Promise.all(systemFolders(env).map((folder) => pathForms(folder))),
  ]);
  return {
    home: homeForms,
    dataDir: dataForms,
    secrets,
    secretOnly,
    providers,
    system: system.flat(),
  };
}

/** Why one absolute form of a root is unsafe, or null. */
function unsafeForm(raw: string, abs: string, home: string, places: Protected): string | null {
  if (path.parse(abs).root === abs || samePath(abs, path.parse(abs).root)) {
    return `${raw}: a whole drive is too much to scan.`;
  }
  for (const { name, forms } of places.secrets) {
    if (!PROVIDER_HOMES.includes(name) && forms.some((form) => samePath(abs, form))) {
      return `${raw}: it holds sign-ins or keys.`;
    }
    if (
      forms.some((form) => isInside(abs, form)) ||
      places.home.some((form) => samePath(abs, form))
    ) {
      return `${raw}: it would include ${tildePath(path.join(home, name), home)}, which holds sign-ins or keys.`;
    }
  }
  for (const { forms } of places.secretOnly) {
    if (forms.some((form) => isInside(form, abs))) return `${raw}: it holds sign-ins or keys.`;
  }
  for (const provider of places.providers.flatMap((place) => place.forms)) {
    if (samePath(abs, provider)) return `${raw}: provider folders hold sign-ins and MCP tokens.`;
    if (isInside(provider, abs)) {
      const first = path.relative(provider, abs).split(/[\\/]+/)[0] ?? "";
      if (!PROVIDER_SAFE.has(first.toLowerCase())) {
        return `${raw}: only the skills, agents, commands, rules or prompts folder of a provider may be scanned.`;
      }
    }
  }
  for (const own of places.dataDir) {
    if (samePath(abs, own) || isInside(own, abs) || isInside(abs, own)) {
      return `${raw}: it overlaps Skill Atlas's own data folder.`;
    }
  }
  return null;
}

/**
 * Why a proposed root is unsafe to scan, or null when it is fine. Both the path as written and the
 * folder it leads to are checked, so a link to a refused place is refused too.
 */
export async function unsafeRoot(
  raw: string,
  home: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | null = null,
): Promise<string | null> {
  const text = raw.trim();
  if (/%[^%\s]+%|\$/.test(text)) return `${raw}: environment variables are not allowed.`;
  if (/^\\\\|^\/\//.test(text)) return `${raw}: network paths are not allowed.`;
  const tilde = /^~(?:[\\/]|$)/.test(text);
  if (!tilde && !path.isAbsolute(text))
    return `${raw}: use an absolute path or one starting with ~/.`;
  if (text.split(/[\\/]+/).includes("..")) return `${raw}: ".." is not allowed.`;
  const abs = path.resolve(tilde ? path.join(home, text.slice(1)) : text);
  const [forms, places] = await Promise.all([pathForms(abs), protectedPlaces(home, env, dataDir)]);
  for (const form of forms) {
    const why = unsafeForm(raw, form, home, places);
    if (why !== null) return why;
    // Some systems keep home folders behind a link into a system folder, such as `/var/home`.
    if (form !== abs && places.home.some((at) => isInside(at, form))) continue;
    if (places.system.some((system) => samePath(form, system) || isInside(system, form))) {
      return `${raw}: system folders are not allowed.`;
    }
  }
  return null;
}

function hasKey(value: unknown, key: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Object.hasOwn(value, key)) return true;
  return Object.values(value).some((child) => hasKey(child, key));
}

function describeChanges(changes: ConfigChanges): string[] {
  const lines: string[] = [];
  const roots = changes.roots;
  if (roots?.hub !== undefined) {
    lines.push(roots.hub === null ? "Scan without a hub folder" : `Use ${roots.hub} as the hub`);
  }
  for (const [key, label] of [
    ["skills", "skills"],
    ["notes", "notes"],
    ["tools", "tools"],
  ] as const) {
    const list = roots?.[key];
    if (list === undefined) continue;
    lines.push(
      list.length === 0 ? `Scan no ${label} folders` : `Scan ${label} in ${list.join(", ")}`,
    );
  }
  for (const workspace of changes.workspaces ?? []) {
    lines.push(`Add the workspace ${workspace.id} at ${workspace.path}`);
  }
  for (const [key, label] of Object.entries(changes.groups ?? {})) {
    lines.push(label === null ? `Stop grouping ${key}` : `Group ${key} under ${label}`);
  }
  if (changes.audit) {
    const rules = changes.audit.disabledRules;
    lines.push(
      rules.length === 0 ? "Turn every check back on" : `Turn off the checks ${rules.join(", ")}`,
    );
  }
  if (changes.chat?.backend !== undefined) {
    lines.push(`Answer Chat with ${BACKENDS[changes.chat.backend].label}`);
  }
  if (changes.chat?.model !== undefined) {
    lines.push(
      changes.chat.model === null
        ? "Use the backend's default model"
        : `Use the model ${changes.chat.model}`,
    );
  }
  return lines;
}

/** Validates a proposed config change. Returns the card to show, or what to fix. */
export async function validateProposal(
  args: Record<string, unknown>,
  home: string,
  env: NodeJS.ProcessEnv,
  dataDir: string | null = null,
): Promise<
  | { ok: true; changes: ConfigChanges; why: string; lines: string[] }
  | { ok: false; errors: string[] }
> {
  if (hasKey(args["changes"], "cliPaths")) {
    return {
      ok: false,
      errors: [
        "chat.cliPaths says which programs Skill Atlas may start, so only the owner sets it, by hand in the config file.",
      ],
    };
  }
  const why = typeof args["why"] === "string" ? args["why"].trim().slice(0, 300) : "";
  if (why === "") return { ok: false, errors: ["Say why in one sentence."] };
  const parsed = changesSchema.safeParse(args["changes"]);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(
        (issue) => `${issue.path.join(".") || "changes"}: ${issue.message}`,
      ),
    };
  }
  const changes = parsed.data;
  const roots = changes.roots;
  const paths = [
    ...(typeof roots?.hub === "string" ? [roots.hub] : []),
    ...(roots?.skills ?? []),
    ...(roots?.notes ?? []),
    ...(roots?.tools ?? []),
    ...(changes.workspaces ?? []).map((workspace) => workspace.path),
  ];
  const errors = (
    await Promise.all(paths.map((item) => unsafeRoot(item, home, env, dataDir)))
  ).filter((problem) => problem !== null);
  for (const rule of changes.audit?.disabledRules ?? []) {
    if (!RULE_IDS.has(rule)) errors.push(`audit.disabledRules: no check is called "${rule}".`);
  }
  const ids = (changes.workspaces ?? []).map((workspace) => workspace.id);
  if (new Set(ids).size !== ids.length) errors.push("workspaces: each ID may appear once.");
  if (errors.length > 0) return { ok: false, errors };
  const lines = describeChanges(changes);
  if (lines.length === 0) return { ok: false, errors: ["The proposal changes nothing."] };
  return { ok: true, changes, why, lines };
}

interface SetupContext {
  sources: AskSources;
  roots: Roots | null;
  backends: readonly ChatBackendInfo[] | null;
  active: { backend: AgentBackendId; model: string | null };
  proposals: ProposalRegistry;
  env: NodeJS.ProcessEnv;
}

/** The `inspect_setup` and `propose_config` tools for one turn. Both are read-only. */
export function setupTools(ctx: SetupContext): SetupTools {
  const home = ctx.roots?.home ?? path.dirname(ctx.sources.agentsRoot);
  const shown = (abs: string) => tildePath(abs, home);
  return {
    inspect: () => {
      const count = (kind: string) => ctx.sources.nodes.filter((node) => node.kind === kind).length;
      const open = ctx.sources.findings.filter((finding) => !finding.dismissed);
      const providers = ctx.sources.nodes.flatMap((node) =>
        node.kind === "provider" ? [{ id: node.provider, name: node.name }] : [],
      );
      return JSON.stringify(
        {
          folders: {
            hub: shown(ctx.sources.agentsRoot),
            ...(ctx.roots ? { skills: shown(ctx.roots.skillsRoot) } : {}),
          },
          providers,
          counts: {
            skills: count("skill"),
            docs: count("doc"),
            mcpServers: count("mcp"),
            tools: count("tool"),
            findings: {
              error: open.filter((finding) => finding.severity === "error").length,
              warning: open.filter((finding) => finding.severity === "warning").length,
              info: open.filter((finding) => finding.severity === "info").length,
            },
          },
          chat: {
            backend: ctx.active.backend,
            model: ctx.active.model,
            backends: (ctx.backends ?? []).map((backend) => ({
              id: backend.id,
              label: backend.label,
              installed: backend.installed,
              supported: backend.supported,
              version: backend.version,
              readOnly: backend.readOnly,
            })),
          },
          note: "propose_config shows the owner a card. Nothing is written until they accept it.",
        },
        null,
        2,
      );
    },
    propose: async (args) => {
      const baseEtag = ctx.sources.configEtag;
      if (baseEtag === undefined) return { ok: false, errors: ["The config is not available."] };
      const checked = await validateProposal(args, home, ctx.env, ctx.roots?.dataDir ?? null);
      if (!checked.ok) return checked;
      const proposalId = ctx.proposals.add(checked.changes, checked.why, baseEtag);
      const action: ProposeConfig = {
        type: "propose_config",
        proposalId,
        baseEtag,
        summary: checked.lines.join("; "),
        changes: checked.lines,
        why: checked.why,
        label: "Config proposal",
      };
      return { ok: true, action };
    },
  };
}
