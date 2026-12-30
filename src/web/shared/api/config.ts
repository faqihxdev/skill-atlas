import { useQuery } from "@tanstack/react-query";
import * as z from "zod/mini";
import {
  chatBackendsSchema,
  chatModelsSchema,
  type AgentBackendId,
  type ChatBackends,
} from "../../../shared/atlas.ts";
import { useChatAgent } from "../state/chatAgent.ts";
import {
  desktop,
  type AgentConnections,
  type ConnectableProviderId,
  type DesktopState,
  type UpdateStatus,
} from "../utils/desktop.ts";
import { workspaceId } from "../utils/workspaceIds.ts";
import { notify, notifyError } from "../ui/Toasts.tsx";
import {
  AGENT_CONNECTIONS_KEY,
  DESKTOP_STATE_KEY,
  UPDATE_STATUS_KEY,
  queryClient,
} from "./queries.ts";
import { reportError } from "./report.ts";

/**
 * Settings, the doctor and the Chat agents. Only lazily loaded code imports this, so none of it
 * is in the map's startup bundle, and nothing here is fetched until a panel asks.
 */

const ruleSchema = z.object({
  id: z.string(),
  severity: z.enum(["error", "warning", "info"]),
  description: z.string(),
  /** Set by servers that mark which checks a person may turn off. */
  optional: z.optional(z.boolean()),
});
export type RuleInfo = z.infer<typeof ruleSchema>;

const configWorkspaceSchema = z.object({
  id: z.string(),
  path: z.string(),
  name: z.optional(z.string()),
});

const configSchema = z.object({
  roots: z.optional(
    z.object({
      hub: z.optional(z.nullable(z.string())),
      skills: z.optional(z.array(z.string())),
    }),
  ),
  workspaces: z.optional(z.array(configWorkspaceSchema)),
  audit: z.optional(z.object({ disabledRules: z.optional(z.array(z.string())) })),
  chat: z.optional(
    z.object({
      backend: z.optional(z.string()),
      model: z.optional(z.nullable(z.string())),
      cliPaths: z.optional(z.record(z.string(), z.string())),
    }),
  ),
  preferences: z.optional(z.object({ defaultWorkspace: z.optional(z.string()) })),
});
type Config = z.infer<typeof configSchema>;

const configViewSchema = z.object({
  config: configSchema,
  status: z.string(),
  usingDefaults: z.optional(z.boolean()),
  etag: z.string(),
  managed: z.boolean(),
  /** `~`-relative path of config.json. */
  file: z.string(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
  canRevert: z.boolean(),
  rules: z.array(ruleSchema),
  effective: z.nullable(
    z.object({
      skillRoots: z.array(z.object({ id: z.string(), path: z.string(), origin: z.string() })),
      workspaces: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          path: z.string(),
          source: z.string(),
          exists: z.boolean(),
        }),
      ),
    }),
  ),
});
export type ConfigView = z.infer<typeof configViewSchema>;
type ConfigWorkspace = z.infer<typeof configWorkspaceSchema>;

const doctorSchema = z.object({
  dataDir: z.string(),
  config: z.object({ file: z.string(), status: z.string() }),
  hub: z.nullable(
    z.object({
      path: z.string(),
      agentsMd: z.boolean(),
      skillsFolder: z.boolean(),
    }),
  ),
  providers: z.array(
    z.object({
      id: z.string(),
      detected: z.boolean(),
      enabled: z.boolean(),
      home: z.string(),
      skillFolders: z.array(z.string()),
    }),
  ),
  skillRoots: z.array(
    z.object({ id: z.string(), path: z.string(), origin: z.string(), exists: z.boolean() }),
  ),
  scan: z.object({ nodes: z.number(), skills: z.number() }),
});

const probeSuggestionSchema = z.object({
  path: z.string(),
  kind: z.enum(["skills-folder", "project"]),
  skills: z.number(),
  reason: z.string(),
});

const probeSchema = z.object({
  path: z.string(),
  skills: z.number(),
  docs: z.number(),
  mcp: z.number(),
  markers: z.array(z.string()),
  kind: z.enum(["skills-folder", "project", "folder"]),
  suggestion: z.optional(probeSuggestionSchema),
});
export type Probe = z.infer<typeof probeSchema>;

const errorSchema = z.object({ error: z.string(), field: z.optional(z.string()) });
const resetResultSchema = z.object({
  ok: z.literal(true),
  damagedCopy: z.optional(z.string()),
});
const desktopStateSchema = z.object({
  ownsServer: z.boolean(),
  serverRunning: z.boolean(),
  keepInTray: z.boolean(),
  startAtLogin: z.boolean(),
  standaloneAutostart: z.boolean(),
});
const connectableProviderSchema = z.enum([
  "agents",
  "claude",
  "codex",
  "antigravity",
  "opencode",
  "cursor",
]);
const agentConnectionsSchema = z.object({
  cli: z.object({
    installed: z.boolean(),
    onPath: z.boolean(),
    commandPath: z.string(),
  }),
  providers: z.array(
    z.object({
      id: connectableProviderSchema,
      detected: z.boolean(),
      targetDir: z.string(),
      status: z.enum(["connected", "outdated", "modified", "not-connected"]),
    }),
  ),
});
const writtenSchema = z.object({
  ok: z.literal(true),
  etag: z.string(),
  config: configSchema,
  /** False when the file already said this. Left out by servers from before it was sent. */
  changed: z.optional(z.boolean()),
});

/** The server's own words for a refusal; it never quotes the file. */
export type Refusal = { ok: false; status: number; error: string };
type Written = z.infer<typeof writtenSchema>;

const NO_ANSWER = "The local server did not answer.";
const CHANGED_SINCE = "Config changed since then; undo the latest change from Preferences instead.";

async function readError(response: Response): Promise<Refusal> {
  const parsed = errorSchema.safeParse(await response.json().catch(() => null));
  return {
    ok: false,
    status: response.status,
    error: parsed.success ? parsed.data.error : NO_ANSWER,
  };
}

async function getJson<Schema extends z.ZodMiniType>(
  url: string,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const response = await fetch(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return schema.parse(await response.json());
}

async function post(
  url: string,
  body: unknown,
  method: "POST" | "PATCH" = "POST",
  etag?: string,
): Promise<Response> {
  return fetch(url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Skill-Atlas": "1",
      ...(etag ? { "If-Match": `"${etag}"` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
}

/** A write's answer: the new config and its etag, or the server's reason it refused. */
async function written(response: Response): Promise<Written | Refusal> {
  if (!response.ok) return readError(response);
  const parsed = writtenSchema.safeParse(await response.json().catch(() => null));
  return parsed.success ? parsed.data : { ok: false, status: 500, error: NO_ANSWER };
}

const CONFIG_KEY = ["config"] as const;
const DOCTOR_KEY = ["doctor"] as const;
const BACKENDS_KEY = ["chat-backends"] as const;

const fetchConfig = () => getJson("/api/config", configViewSchema);

export function useConfigQuery() {
  return useQuery({ queryKey: CONFIG_KEY, queryFn: fetchConfig, staleTime: 0 });
}

export function useDoctorQuery(enabled = true) {
  return useQuery({
    queryKey: DOCTOR_KEY,
    queryFn: () => getJson("/api/doctor", doctorSchema),
    staleTime: 0,
    enabled,
  });
}

/** Asks the server for each agent CLI it can find, and remembers which one Chat answers with. */
async function fetchBackends(refresh: boolean): Promise<ChatBackends> {
  const response = refresh
    ? await post("/api/chat/backends/refresh", {})
    : await fetch("/api/chat/backends", { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`/api/chat/backends answered ${response.status}`);
  const backends = chatBackendsSchema.parse(await response.json());
  const agent = useChatAgent.getState();
  const usable = (id: AgentBackendId | null) =>
    id !== null && backends.backends.some((item) => item.id === id && item.supported);
  if (agent.backend !== null && !usable(agent.backend)) agent.choose(null, null);
  agent.learn(usable(backends.active.backend) ? backends.active.backend : null);
  return backends;
}

export function useBackendsQuery() {
  return useQuery({ queryKey: BACKENDS_KEY, queryFn: () => fetchBackends(false) });
}

/** Searches PATH and the known install folders again, so a CLI installed since shows up. */
export async function refreshBackends(): Promise<void> {
  try {
    queryClient.setQueryData(BACKENDS_KEY, await fetchBackends(true));
  } catch (error) {
    reportError("refresh-backends", error);
    notifyError("Could not check for agent CLIs", NO_ANSWER);
  }
}

export function useModelsQuery(backend: AgentBackendId | null) {
  return useQuery({
    queryKey: ["chat-models", backend],
    queryFn: () =>
      getJson(`/api/chat/backends/${encodeURIComponent(backend ?? "")}/models`, chatModelsSchema),
    enabled: backend !== null,
    retry: false,
  });
}

export async function probePath(path: string): Promise<{ ok: true; probe: Probe } | Refusal> {
  try {
    const response = await post("/api/config/probe-path", { path });
    if (!response.ok) return await readError(response);
    return { ok: true, probe: probeSchema.parse(await response.json()) };
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/** After any config write: the scan, the doctor and the settings view are read again. */
function refreshAfterWrite(): void {
  void queryClient.invalidateQueries({ queryKey: CONFIG_KEY });
  void queryClient.invalidateQueries({ queryKey: DOCTOR_KEY });
  void queryClient.invalidateQueries({ queryKey: ["atlas"] });
  // A write can change which agent Chat answers with.
  void queryClient.invalidateQueries({ queryKey: BACKENDS_KEY });
}

async function freshConfig(): Promise<ConfigView> {
  return queryClient.fetchQuery({ queryKey: CONFIG_KEY, queryFn: fetchConfig, staleTime: 0 });
}

/** The config the page last read, or the file's own when a write or a rescan made that one old. */
async function currentConfig(): Promise<ConfigView> {
  const state = queryClient.getQueryState(CONFIG_KEY);
  const cached = queryClient.getQueryData<ConfigView>(CONFIG_KEY);
  return cached && state && !state.isInvalidated ? cached : freshConfig();
}

/** This tab's own pick gives way once a write changes which agent or model the config names. */
function followChatAgent(before: Config, after: Config): void {
  const same =
    before.chat?.backend === after.chat?.backend &&
    (before.chat?.model ?? null) === (after.chat?.model ?? null);
  if (!same) useChatAgent.getState().choose(null, null);
}

/**
 * Restores config.json as it was before the write that answered with `etag`. A newer change is
 * refused rather than undone in its place. The revert is itself a write.
 */
export async function revertConfig(etag: string): Promise<Refusal | null> {
  try {
    const before = await currentConfig();
    const result = await written(await post("/api/config/revert", {}, "POST", etag));
    if (!result.ok) {
      if (result.status !== 412) return result;
      void queryClient.invalidateQueries({ queryKey: CONFIG_KEY });
      return { ...result, error: CHANGED_SINCE };
    }
    followChatAgent(before.config, result.config);
    refreshAfterWrite();
    notify("Change undone");
    return null;
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/**
 * Confirms a write. One that changed nothing gets no Undo: its etag is an earlier change's, which
 * the Undo would take back instead.
 */
function confirmWrite(title: string, { etag, changed }: Written, onUndone?: () => void): void {
  if (changed === false) {
    notify(title);
    return;
  }
  notify(title, {
    label: "Undo",
    key: "config",
    run: () => {
      void revertConfig(etag).then((refusal) => {
        if (refusal) notifyError("Could not undo the change", refusal.error);
        else onUndone?.();
      });
    },
  });
}

/**
 * Sends a write for the config the page last read. When the file changed since, it reads it again
 * and tries once more, so one setting never undoes another.
 */
async function writeCurrent(
  send: (view: ConfigView) => Promise<Response>,
): Promise<Written | Refusal> {
  const result = await written(await send(await currentConfig()));
  if (result.ok || result.status !== 412) return result;
  return written(await send(await freshConfig()));
}

/**
 * Writes a JSON Merge Patch to config.json. A patch that replaces a list is a function of the
 * config, so a second try builds it from what the file holds by then. Returns the server's refusal
 * for the caller to show beside the field it came from.
 */
export async function saveConfig(
  patch: Record<string, unknown> | ((config: Config) => Record<string, unknown>),
  done: string,
): Promise<Refusal | null> {
  try {
    const result = await writeCurrent((view) =>
      post(
        "/api/config",
        typeof patch === "function" ? patch(view.config) : patch,
        "PATCH",
        view.etag,
      ),
    );
    if (!result.ok) return result;
    refreshAfterWrite();
    confirmWrite(done, result);
    return null;
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/** Saves the program Chat runs for an agent. The server checks its name and `--version` first. */
export async function saveCliPath(
  backend: AgentBackendId,
  path: string | null,
): Promise<Refusal | null> {
  try {
    const result = await writeCurrent((view) =>
      post("/api/config/cli-path", { backend, path }, "POST", view.etag),
    );
    if (!result.ok) return result;
    refreshAfterWrite();
    queryClient.setQueryData(BACKENDS_KEY, await fetchBackends(true));
    confirmWrite(path === null ? "Custom CLI path removed" : "CLI path saved", result);
    return null;
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/**
 * Applies a stored proposal by its ID, so exactly what the card showed reaches the file, and only
 * the config it was made for. The etag it answers with is what a later Revert undoes; it is null
 * when the config already said all of it, since there is nothing of the proposal's to undo.
 */
export async function applyProposal(
  proposal: { proposalId: string; baseEtag?: string | undefined },
  done: string,
  onUndone: () => void,
): Promise<{ ok: true; etag: string | null } | Refusal> {
  try {
    const before = await currentConfig();
    const result = await written(
      await post(
        `/api/config/proposals/${encodeURIComponent(proposal.proposalId)}/apply`,
        {},
        "POST",
        proposal.baseEtag ?? before.etag,
      ),
    );
    if (!result.ok) return result;
    followChatAgent(before.config, result.config);
    refreshAfterWrite();
    if (result.changed === false) return { ok: true, etag: null };
    confirmWrite(done, result, onUndone);
    return { ok: true, etag: result.etag };
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/** Sets a broken config.json aside and starts again from the defaults. */
export async function resetConfig(): Promise<{ ok: true; damagedCopy: string | null } | Refusal> {
  try {
    const { etag } = await currentConfig();
    const response = await post("/api/config/reset", {}, "POST", etag);
    if (!response.ok) {
      // The file may have been fixed since; the page shows what it holds now.
      if (response.status === 412) void queryClient.invalidateQueries({ queryKey: CONFIG_KEY });
      return await readError(response);
    }
    const parsed = resetResultSchema.safeParse(await response.json().catch(() => null));
    const damagedCopy = parsed.success ? (parsed.data.damagedCopy ?? null) : null;
    refreshAfterWrite();
    return { ok: true, damagedCopy };
  } catch {
    return { ok: false, status: 0, error: NO_ANSWER };
  }
}

/** Workspace entries as the file has them. */
export function configWorkspaces(view: ConfigView | undefined): ConfigWorkspace[] {
  return view?.config.workspaces ?? [];
}

/** Adds a folder of skills to what Skill Atlas reads. */
export async function addSkillFolder(path: string): Promise<Refusal | null> {
  const view = await freshConfig().catch(() => undefined);
  if (view?.config.roots?.skills?.includes(path)) return null;
  return saveConfig(
    ({ roots }) => ({
      roots: { skills: [...(roots?.skills ?? []).filter((item) => item !== path), path] },
    }),
    `Added ${path}`,
  );
}

/** Adds a project folder as a workspace; `onAdded` gets its ID once it is saved. */
export async function addWorkspace(
  path: string,
  onAdded?: (id: string) => void,
): Promise<Refusal | null> {
  const name = path.split(/[\\/]/).findLast((part) => part !== "") ?? path;
  let id = "";
  const refusal = await saveConfig(({ workspaces = [] }) => {
    id = workspaceId(name, new Set(workspaces.map((item) => item.id)));
    return { workspaces: [...workspaces, { id, path, name }] };
  }, `Added project ${name}`);
  if (!refusal) onAdded?.(id);
  return refusal;
}

function desktopErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim() !== "") return error.trim();
  if (error instanceof Error && error.message.trim() !== "") return error.message.trim();
  return "Desktop setting could not be changed.";
}

async function runDesktopAction(
  action: () => Promise<DesktopState>,
  message: (next: DesktopState) => string,
): Promise<string | null> {
  try {
    const next = desktopStateSchema.parse(await action());
    queryClient.setQueryData(DESKTOP_STATE_KEY, next);
    notify(message(next));
    return null;
  } catch (error) {
    reportError("desktop-settings", error);
    void queryClient.invalidateQueries({ queryKey: DESKTOP_STATE_KEY });
    return desktopErrorMessage(error);
  }
}

export function useDesktopStateQuery() {
  return useQuery({
    queryKey: DESKTOP_STATE_KEY,
    enabled: desktop !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async () => {
      if (!desktop) throw new Error("Desktop bridge unavailable");
      return desktopStateSchema.parse(await desktop.desktopState());
    },
  });
}

export async function setDesktopKeepInTray(enabled: boolean): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "Desktop settings are only available in the desktop app.";
  return runDesktopAction(
    () => bridge.setKeepInTray(enabled),
    (next) =>
      next.keepInTray
        ? "Closing the window hides it to the tray"
        : "Closing the window stops Skill Atlas",
  );
}

export async function setDesktopStartAtLogin(enabled: boolean): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "Desktop settings are only available in the desktop app.";
  return runDesktopAction(
    () => bridge.setStartAtLogin(enabled),
    (next) =>
      next.startAtLogin ? "Starts quietly in the tray at login" : "No longer starts at login",
  );
}

export async function switchDesktopToTrayOwner(): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "Desktop settings are only available in the desktop app.";
  return runDesktopAction(
    () => bridge.switchToTrayOwner(),
    () => "Skill Atlas now runs from the tray app",
  );
}

export async function startDesktopLocalServer(): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "Desktop settings are only available in the desktop app.";
  return runDesktopAction(
    () => bridge.startLocalServer(),
    () => "Local server started",
  );
}

async function runConnectionsAction(
  action: () => Promise<AgentConnections>,
  message: (next: AgentConnections) => string,
  rescanAtlas = false,
): Promise<string | null> {
  try {
    const next = agentConnectionsSchema.parse(await action());
    queryClient.setQueryData(AGENT_CONNECTIONS_KEY, next);
    if (rescanAtlas) {
      await post("/api/rescan", {}).catch(() => undefined);
      void queryClient.invalidateQueries({ queryKey: ["atlas"] });
      void queryClient.invalidateQueries({ queryKey: DOCTOR_KEY });
    }
    notify(message(next));
    return null;
  } catch (error) {
    reportError("agent-connections", error);
    void queryClient.invalidateQueries({ queryKey: AGENT_CONNECTIONS_KEY });
    return desktopErrorMessage(error);
  }
}

export function useAgentConnectionsQuery() {
  return useQuery({
    queryKey: AGENT_CONNECTIONS_KEY,
    enabled: desktop !== null,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: async () => {
      if (!desktop) throw new Error("Desktop bridge unavailable");
      return agentConnectionsSchema.parse(await desktop.agentConnections());
    },
  });
}

export async function connectDesktopAgents(
  providers: readonly ConnectableProviderId[],
): Promise<{ errors: Record<string, string>; connected: number }> {
  const bridge = desktop;
  if (!bridge) {
    return {
      errors: { all: "One-click agent setup is only available in the desktop app." },
      connected: 0,
    };
  }
  if (providers.length === 0) return { errors: {}, connected: 0 };
  const errors: Record<string, string> = {};
  let latest: AgentConnections | null = null;
  let connected = 0;
  for (const id of providers) {
    try {
      latest = agentConnectionsSchema.parse(await bridge.connectAgent(id, false));
      queryClient.setQueryData(AGENT_CONNECTIONS_KEY, latest);
      connected += 1;
    } catch (error) {
      reportError("agent-connections", error);
      errors[id] = desktopErrorMessage(error);
    }
  }
  if (connected > 0) {
    await post("/api/rescan", {}).catch(() => undefined);
    void queryClient.invalidateQueries({ queryKey: ["atlas"] });
    void queryClient.invalidateQueries({ queryKey: DOCTOR_KEY });
  }
  if (Object.keys(errors).length > 0) {
    void queryClient.invalidateQueries({ queryKey: AGENT_CONNECTIONS_KEY });
  }
  if (connected === providers.length) {
    notify("Connected detected agents");
  } else if (connected > 0) {
    notify(`Connected ${connected} of ${providers.length} detected agents`);
  }
  return { errors, connected };
}

export async function connectDesktopAgent(
  provider: ConnectableProviderId | "all",
  label: string,
  force = false,
): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "One-click agent setup is only available in the desktop app.";
  return runConnectionsAction(
    () => bridge.connectAgent(provider, force),
    () =>
      provider === "all"
        ? "Connected detected agents"
        : force
          ? `Replaced ${label} setup skill`
          : `Connected ${label}`,
    true,
  );
}

export async function disconnectDesktopAgent(
  provider: ConnectableProviderId,
  label: string,
): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "One-click agent setup is only available in the desktop app.";
  return runConnectionsAction(
    () => bridge.disconnectAgent(provider),
    () => `Disconnected ${label}`,
    true,
  );
}

export async function setDesktopCliInPath(enabled: boolean): Promise<string | null> {
  const bridge = desktop;
  if (!bridge) return "CLI PATH setup is only available in the desktop app.";
  return runConnectionsAction(
    () => bridge.setCliInPath(enabled),
    (next) =>
      next.cli.installed
        ? "Installed skill-atlas command. Open a new terminal to use it."
        : "Removed skill-atlas command from PATH",
  );
}

const updateInfoSchema = z.object({
  version: z.string(),
  notes: z.nullable(z.string()),
  pubDate: z.nullable(z.string()),
});

const updateStatusSchema = z.object({
  configured: z.boolean(),
  currentVersion: z.string(),
  available: z.nullable(updateInfoSchema),
});

export function useUpdateStatusQuery() {
  return useQuery({
    queryKey: UPDATE_STATUS_KEY,
    enabled: desktop !== null && typeof desktop.checkForUpdate === "function",
    staleTime: 30 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      if (!desktop?.checkForUpdate) throw new Error("Desktop updater unavailable");
      return updateStatusSchema.parse(await desktop.checkForUpdate());
    },
  });
}

export async function checkDesktopUpdate(): Promise<{
  status: UpdateStatus | null;
  error: string | null;
}> {
  if (!desktop?.checkForUpdate) {
    return { status: null, error: "In-app updates are only available in the desktop app." };
  }
  try {
    const next = updateStatusSchema.parse(await desktop.checkForUpdate());
    queryClient.setQueryData(UPDATE_STATUS_KEY, next);
    if (next.configured && next.available === null) {
      notify("Skill Atlas is up to date");
    }
    return { status: next, error: null };
  } catch (error) {
    reportError("desktop-update", error);
    return { status: null, error: desktopErrorMessage(error) };
  }
}

export async function installDesktopUpdate(): Promise<string | null> {
  if (!desktop?.installUpdate) {
    return "In-app updates are only available in the desktop app.";
  }
  try {
    await desktop.installUpdate();
    notify("Installing update and restarting");
    return null;
  } catch (error) {
    reportError("desktop-update", error);
    return desktopErrorMessage(error);
  }
}
