import { Dialog } from "@base-ui/react/dialog";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Switch } from "@base-ui/react/switch";
import { Toast } from "@base-ui/react/toast";
import { Check, ChevronRight, ExternalLink, Folder, RefreshCw, Terminal, X } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode, type RefObject } from "react";
import type { AgentBackendId, ProviderId } from "../../../shared/atlas.ts";
import {
  addSkillFolder,
  addWorkspace,
  checkDesktopUpdate,
  configWorkspaces,
  connectDesktopAgent,
  connectDesktopAgents,
  disconnectDesktopAgent,
  installDesktopUpdate,
  refreshBackends,
  resetConfig,
  saveCliPath,
  saveConfig,
  setDesktopCliInPath,
  setDesktopKeepInTray,
  setDesktopStartAtLogin,
  startDesktopLocalServer,
  switchDesktopToTrayOwner,
  useAgentConnectionsQuery,
  useBackendsQuery,
  useConfigQuery,
  useDesktopStateQuery,
  useModelsQuery,
  useUpdateStatusQuery,
  type ConfigView,
  type RuleInfo,
} from "../../shared/api/config.ts";
import { leaveWorkspace, switchWorkspace } from "../../shared/api/queries.ts";
import { reportError } from "../../shared/api/report.ts";
import { AGENT_SHORT_NAME, useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { preferencesOriginElement, useUi, type PreferencesSection } from "../../shared/state/ui.ts";
import { GLOBAL_WORKSPACE, useWorkspace } from "../../shared/state/workspace.ts";
import { Button, IconButton } from "../../shared/ui/Button.tsx";
import { CopyButton, CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { SeverityMark } from "../../shared/ui/Marks.tsx";
import { PathField } from "../../shared/ui/PathField.tsx";
import { PathText } from "../../shared/ui/PathText.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { undoLatest } from "../../shared/ui/Toasts.tsx";
import { WhereWeLooked } from "../../shared/ui/WhereWeLooked.tsx";
import {
  AGENT_INSTALLS,
  CONNECTABLE_AGENTS,
  VERIFY_CONNECTION_PROMPT,
  installSkillCommand,
  setupPrompt,
} from "../../shared/utils/agents.ts";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import {
  desktop,
  type ConnectableProviderId,
  type DesktopState,
  type ProviderSkillStatus,
} from "../../shared/utils/desktop.ts";
import { prefersReducedMotion } from "../../shared/utils/motion.ts";

/** Checks a person may turn off: opinions about one way of working, not broken config or files. */
const OPTIONAL_PREFIXES = ["mac-sync-", "registry-", "setup-"];
const OPTIONAL_IDS: ReadonlySet<string> = new Set([
  "long-skill-file",
  "unreferenced-file",
  "invocation-mismatch",
  "antigravity-missing",
  "claude-link-missing",
  "mcp-uneven",
  "unknown-mcp-server",
]);

function isOptional(rule: RuleInfo): boolean {
  if (rule.id === "setup-config-invalid") return false;
  if (rule.optional !== undefined) return rule.optional;
  return (
    OPTIONAL_IDS.has(rule.id) ||
    rule.id.endsWith("-only-skill") ||
    OPTIONAL_PREFIXES.some((prefix) => rule.id.startsWith(prefix))
  );
}

function checkGroupName(ruleId: string): string {
  if (
    ruleId.startsWith("setup-") ||
    ruleId.startsWith("registry-") ||
    ruleId.startsWith("mac-sync-")
  ) {
    return "Setup & structure";
  }
  if (
    ruleId.endsWith("-only-skill") ||
    ruleId === "antigravity-missing" ||
    ruleId === "claude-link-missing" ||
    ruleId === "mcp-uneven" ||
    ruleId === "unknown-mcp-server"
  ) {
    return "Cross-agent alignment";
  }
  return "Skill hygiene";
}

type NavSectionId = Exclude<PreferencesSection, "looked">;

function navSectionFor(section: PreferencesSection | null): NavSectionId {
  if (section === "looked") return "looks";
  if (section === "desktop" && !desktop) return "chat";
  return section ?? "chat";
}

const ROW = "flex min-h-[44px] items-center gap-2.5 py-1";

function Section({
  id,
  title,
  subtitle,
  children,
}: {
  id: NavSectionId;
  title: string;
  subtitle?: string;
  children: ReactNode;
}) {
  return (
    <section
      role="group"
      aria-labelledby={`prefs-${id}`}
      data-prefs-section={id}
      className="border-b border-hairline px-5 pt-3.5 pb-4 last:border-b-0"
    >
      <div className="mb-2">
        <h3
          id={`prefs-${id}`}
          tabIndex={-1}
          className="font-display text-[0.9375rem] font-semibold text-ink-primary outline-none"
        >
          {title}
        </h3>
        {subtitle ? (
          <p className="mt-0.5 text-[0.8125rem] leading-snug text-ink-muted">{subtitle}</p>
        ) : null}
      </div>
      <div className="space-y-2.5">{children}</div>
    </section>
  );
}

function RadioMark() {
  return (
    <span
      aria-hidden
      className="inline-flex size-[16px] shrink-0 items-center justify-center rounded-full border border-control-edge group-data-[checked]:border-ink-primary"
    >
      <Radio.Indicator className="size-[8px] rounded-full bg-ink-primary" />
    </span>
  );
}

function ToggleSwitch({
  id,
  checked,
  disabled,
  ariaDisabled,
  buttonRef,
  labelledBy,
  describedBy,
  dataAttr,
  onCheckedChange,
}: {
  id: string;
  checked: boolean;
  disabled?: boolean;
  ariaDisabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  labelledBy: string;
  describedBy?: string;
  dataAttr: Record<string, string>;
  onCheckedChange: (next: boolean) => void;
}) {
  return (
    <Switch.Root
      id={id}
      ref={buttonRef}
      checked={checked}
      disabled={disabled}
      {...(ariaDisabled ? { "aria-disabled": true } : {})}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      {...dataAttr}
      className="pressable relative inline-flex h-[20px] w-[36px] shrink-0 items-center rounded-full border border-control-edge bg-canvas p-[2px] outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:opacity-60 data-[checked]:border-ink-primary data-[checked]:bg-ink-primary"
      onCheckedChange={(next) => {
        if (ariaDisabled) return;
        onCheckedChange(next);
      }}
    >
      <Switch.Thumb className="block size-[14px] rounded-full bg-ink-muted transition-transform duration-(--dur-fast) ease-out-soft data-[checked]:translate-x-[16px] data-[checked]:bg-canvas" />
    </Switch.Root>
  );
}

/** Compact 1-line pinned bar so broken-config notice stays visible without collapsing the scroller at 200% text. */
function ConfigHealthStrip({
  view,
  onReview,
}: {
  view: ConfigView | undefined;
  onReview: () => void;
}) {
  const broken = view !== undefined && (view.status === "invalid" || view.status === "unsupported");
  if (!broken) return null;
  const newer = view.status === "unsupported";
  return (
    <div
      role="alert"
      data-config-broken-strip
      className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-canvas px-5 py-1.5 text-[0.8125rem]"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <SeverityMark severity={newer ? "warning" : "error"} />
        <span className="truncate font-medium text-ink-primary">
          {newer ? "config.json is from a newer Skill Atlas" : "config.json has an error"}
        </span>
      </span>
      <Button variant="ghost" className="px-2" onClick={onReview}>
        Review
      </Button>
    </div>
  );
}

/** Scrollable broken-config details, 2-step reset confirmation, and copyable backup path notice. */
function ConfigHealthCard({
  view,
  backupPath,
  onResetComplete,
  onDismissBackup,
}: {
  view: ConfigView | undefined;
  backupPath: string | null;
  onResetComplete: (damagedCopy: string | null) => void;
  onDismissBackup: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);
  const broken = view !== undefined && (view.status === "invalid" || view.status === "unsupported");

  if (!broken || !view) {
    if (backupPath === null) return null;
    return (
      <div
        id="prefs-config-health"
        role="status"
        data-config-reset-notice
        className="flex items-start gap-2.5 border-b border-hairline bg-canvas px-5 py-3 text-[0.8125rem] leading-snug text-ink-secondary"
      >
        <Check size={14} aria-hidden className="mt-[2px] shrink-0 text-ink-primary" />
        <div className="min-w-0 flex-1">
          <p>
            Settings were reset to defaults. Your previous config was backed up to{" "}
            <PathText path={backupPath} />.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <CopyIconButton label="Copy the backup folder path" getText={() => backupPath} />
          <IconButton label="Dismiss reset notice" size="sm" onClick={onDismissBackup}>
            <X size={13} aria-hidden />
          </IconButton>
        </div>
      </div>
    );
  }

  const newer = view.status === "unsupported";
  const headline = newer
    ? view.usingDefaults
      ? "config.json was made by a newer Skill Atlas. Skill Atlas is using defaults until you update."
      : "config.json was made by a newer Skill Atlas. Skill Atlas is using the last working copy until you update."
    : view.usingDefaults
      ? "config.json has an error. Skill Atlas is using defaults."
      : "config.json has an error. Skill Atlas is using the last working copy.";

  return (
    <div
      id="prefs-config-health"
      tabIndex={-1}
      role="alert"
      data-config-broken-banner
      className="flex gap-2.5 border-b border-edge bg-canvas px-5 py-3.5 outline-none"
    >
      <SeverityMark severity={newer ? "warning" : "error"} onCap="text-[0.84375rem] leading-snug" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-[0.84375rem] leading-snug font-medium text-ink-primary">{headline}</p>
        {view.issues.length > 0 ? (
          <ul className="space-y-0.5 text-[0.78125rem] leading-snug text-ink-secondary">
            {view.issues.map((issue) => (
              <li key={`${issue.path}-${issue.message}`} className="[overflow-wrap:anywhere]">
                {issue.path ? <code className="font-mono">{issue.path}</code> : null}
                {issue.path ? ": " : ""}
                {issue.message}
              </li>
            ))}
          </ul>
        ) : null}
        {newer ? (
          <p className="text-[0.78125rem] leading-snug text-ink-muted">
            Update Skill Atlas to keep these settings, or reset only if you want to start over with
            this older version.
          </p>
        ) : null}
        {confirming ? (
          <div className="space-y-2 rounded-md border border-hairline bg-surface p-2.5">
            <p className="text-[0.78125rem] leading-snug text-ink-secondary">
              Resetting moves the current config.json into a backup folder and clears Undo history.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                aria-disabled={resetting}
                onClick={() => {
                  if (resetting) return;
                  setResetting(true);
                  setResetError(null);
                  void resetConfig().then((result) => {
                    setResetting(false);
                    if (!result.ok) {
                      setResetError(result.error);
                      return;
                    }
                    setConfirming(false);
                    onResetComplete(result.damagedCopy);
                  });
                }}
              >
                {resetting ? "Resetting…" : "Confirm reset"}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirming(false);
                  setResetError(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : (
          <Button variant={newer ? "ghost" : "secondary"} onClick={() => setConfirming(true)}>
            Reset to defaults…
          </Button>
        )}
        {resetError ? <p className="text-[0.78125rem] text-ink-primary">{resetError}</p> : null}
      </div>
    </div>
  );
}

function providerStatusText(status: ProviderSkillStatus["status"], detected: boolean): string {
  if (status === "connected") return "Connected";
  if (status === "outdated") return "Update available";
  if (status === "modified") return "Edited locally · left untouched";
  return detected ? "Found · not connected" : "Not detected";
}

function AgentLogo({ id }: { id: ConnectableProviderId }) {
  if (id === "agents") {
    return <Folder size={14} aria-hidden className="shrink-0 text-ink-secondary" />;
  }
  return <ProviderLogo provider={id as ProviderId} size={14} className="shrink-0" />;
}

function ConnectAgents({ view }: { view: ConfigView | undefined }) {
  const connections = useAgentConnectionsQuery();
  const backends = useBackendsQuery();
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [confirmReplace, setConfirmReplace] = useState<ConnectableProviderId | null>(null);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const summaryBannerRef = useRef<HTMLDivElement | null>(null);
  const file = view?.file ?? null;
  const isBusy = busyIds.size > 0;

  const runAction = async (
    key: string,
    task: () => Promise<string | null>,
    focusSummaryOnDone = false,
  ) => {
    if (isBusy) return;
    setBusyIds(new Set([key]));
    setRowErrors((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    const problem = await task();
    setBusyIds(new Set());
    if (problem) {
      setRowErrors((prev) => ({ ...prev, [key]: problem }));
    } else if (focusSummaryOnDone) {
      summaryBannerRef.current?.focus({ preventScroll: true });
    }
  };

  const runConnectAll = async (ids: readonly ConnectableProviderId[]) => {
    if (isBusy || ids.length === 0) return;
    setBusyIds(new Set<string>(["all", ...ids]));
    setRowErrors((prev) => {
      const next = { ...prev };
      delete next["all"];
      for (const id of ids) delete next[id];
      return next;
    });
    const { errors, connected } = await connectDesktopAgents(ids);
    setBusyIds(new Set());
    if (Object.keys(errors).length > 0) {
      setRowErrors((prev) => ({ ...prev, ...errors }));
    } else if (connected > 0) {
      summaryBannerRef.current?.focus({ preventScroll: true });
    }
  };

  // Merge Chat's installed-CLI detection with folder detection so Connect and Chat never disagree.
  const installedClis = new Set(
    (backends.data?.backends ?? []).filter((item) => item.installed).map((item) => item.id),
  );
  const providers = (connections.data?.providers ?? []).map((item) => ({
    ...item,
    detected: item.detected || installedClis.has(item.id as never),
  }));
  const detectedAny = providers.some((item) => item.detected);
  const detectedConnectable = providers.filter(
    (item) => item.detected && (item.status === "not-connected" || item.status === "outdated"),
  );
  const connectedCount = providers.filter(
    (item) => item.status === "connected" || item.status === "modified",
  ).length;
  const anyConnected = connectedCount > 0;
  const cli = connections.data?.cli ?? null;

  return (
    <>
      <div
        data-agent-prompt-card
        className="space-y-2 rounded-lg border border-hairline bg-canvas px-3 py-2.5"
      >
        <div className="space-y-0.5">
          <p className="text-[0.84375rem] font-medium text-ink-primary">
            One-time setup with an external agent
          </p>
          <p className="text-[0.75rem] leading-snug text-ink-muted">
            Paste into Claude Code, Codex, or Cursor to inspect or tune your Skill Atlas config once
            without installing any skill files.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton wrap getText={() => setupPrompt(file)}>
            Copy setup prompt
          </CopyButton>
          {file ? (
            <CopyButton wrap getText={() => file}>
              Copy config.json path
            </CopyButton>
          ) : null}
        </div>
      </div>

      {desktop ? (
        connections.isPending ? (
          <p className="text-[0.8125rem] text-ink-muted">Checking CLI and agent setup…</p>
        ) : !connections.data ? (
          <div className="space-y-2">
            <p role="alert" className="text-[0.8125rem] text-ink-primary">
              Could not check CLI and connected agents.
            </p>
            <Button onClick={() => void connections.refetch()}>Try again</Button>
          </div>
        ) : cli ? (
          <div
            data-cli-path-card
            className="space-y-1.5 rounded-lg border border-hairline bg-canvas px-3 py-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Terminal size={15} aria-hidden className="mt-[2px] shrink-0 text-ink-secondary" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="text-[0.84375rem] font-medium text-ink-primary">
                      Terminal command (
                      <code className="font-mono text-[0.8125rem]">skill-atlas</code>)
                    </span>
                    <span className="text-[0.75rem] text-ink-muted">
                      {cli.installed
                        ? cli.onPath
                          ? "Ready in terminals"
                          : "Installed · open a new terminal"
                        : "Not on PATH"}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[0.75rem] leading-snug text-ink-muted">
                    Run <code className="font-mono">skill-atlas</code> from any terminal.
                  </p>
                </div>
              </div>
              <Button
                variant={cli.installed ? "ghost" : "secondary"}
                aria-disabled={isBusy}
                onClick={() => void runAction("cli", () => setDesktopCliInPath(!cli.installed))}
              >
                {busyIds.has("cli")
                  ? cli.installed
                    ? "Removing…"
                    : "Adding…"
                  : cli.installed
                    ? "Remove from PATH"
                    : "Add to PATH"}
              </Button>
            </div>
            {rowErrors["cli"] ? (
              <p
                role="alert"
                data-connect-error
                className="pl-6 text-[0.78125rem] leading-snug text-ink-primary"
              >
                {rowErrors["cli"]}
              </p>
            ) : null}
          </div>
        ) : null
      ) : null}

      <div>
        <button
          type="button"
          data-connect-skills-toggle
          aria-expanded={skillsOpen}
          aria-controls="prefs-agent-skills"
          className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => setSkillsOpen(!skillsOpen)}
        >
          <ChevronRight
            size={13}
            aria-hidden
            className={`transition-transform duration-(--dur-mid) ease-out-soft ${skillsOpen ? "rotate-90" : ""}`}
          />
          <span>Install reusable setup skill in agents</span>
          {connectedCount > 0 ? (
            <span className="text-ink-muted">({connectedCount} connected)</span>
          ) : null}
        </button>
        <Fold open={skillsOpen} id="prefs-agent-skills">
          <div className="space-y-3 pt-2">
            <p className="text-[0.75rem] leading-snug text-ink-muted">
              Optional. Only needed if you regularly ask external agents to inspect or configure
              Skill Atlas over time.
            </p>
            {desktop && connections.data ? (
              <>
                {detectedAny ? (
                  <div
                    ref={summaryBannerRef}
                    tabIndex={-1}
                    data-connect-summary
                    className="space-y-1.5 rounded-lg border border-hairline bg-canvas px-3 py-2.5 outline-none"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      {detectedConnectable.length > 0 ? (
                        <>
                          <p className="min-w-0 flex-1 text-[0.8125rem] leading-snug text-ink-secondary">
                            Install the setup skill for detected agents.
                          </p>
                          <Button
                            variant="primary"
                            aria-disabled={isBusy}
                            onClick={() =>
                              void runConnectAll(detectedConnectable.map((item) => item.id))
                            }
                          >
                            {busyIds.has("all") ? "Connecting…" : "Connect all found"}
                          </Button>
                        </>
                      ) : (
                        <p className="flex min-h-[32px] items-center gap-2 text-[0.8125rem] font-medium text-ink-primary">
                          <Check size={14} aria-hidden className="shrink-0" />
                          All detected agents are connected.
                        </p>
                      )}
                    </div>
                    {rowErrors["all"] ? (
                      <p
                        role="alert"
                        data-connect-error
                        className="text-[0.78125rem] text-ink-primary"
                      >
                        {rowErrors["all"]}
                      </p>
                    ) : null}
                  </div>
                ) : null}

                <ul
                  aria-label="Connectable agents"
                  data-connect-agents-list
                  className="divide-y divide-hairline rounded-lg border border-hairline bg-canvas"
                >
                  {CONNECTABLE_AGENTS.map((meta) => {
                    const info = providers.find((item) => item.id === meta.id);
                    if (!info) return null;
                    const rowBusy = busyIds.has(meta.id);
                    const replacing = confirmReplace === meta.id;
                    return (
                      <li
                        key={meta.id}
                        data-connect-agent={meta.id}
                        className="space-y-1.5 px-3 py-2"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-1 items-start gap-2.5">
                            <span className="mt-[3px] shrink-0">
                              <AgentLogo id={meta.id} />
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="text-[0.84375rem] font-medium text-ink-primary">
                                  {meta.label}
                                </span>
                                <span className="text-[0.75rem] text-ink-muted">
                                  {providerStatusText(info.status, info.detected)}
                                </span>
                              </div>
                              <PathText
                                path={info.targetDir}
                                className="mt-0.5 block truncate text-[0.71875rem] text-ink-muted"
                              />
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            {info.status === "connected" ? (
                              <Button
                                variant="ghost"
                                aria-disabled={isBusy}
                                onClick={() =>
                                  void runAction(meta.id, () =>
                                    disconnectDesktopAgent(meta.id, meta.label),
                                  )
                                }
                              >
                                {rowBusy ? "Removing…" : "Disconnect"}
                              </Button>
                            ) : info.status === "modified" ? (
                              <>
                                <CopyIconButton
                                  label={`Copy ${meta.label} skill folder path`}
                                  getText={() => info.targetDir}
                                />
                                {!replacing ? (
                                  <Button
                                    variant="secondary"
                                    aria-disabled={isBusy}
                                    onClick={() => setConfirmReplace(meta.id)}
                                  >
                                    Replace with ours…
                                  </Button>
                                ) : null}
                              </>
                            ) : (
                              <Button
                                variant={info.detected ? "secondary" : "ghost"}
                                aria-disabled={isBusy}
                                onClick={() =>
                                  void runAction(meta.id, () =>
                                    connectDesktopAgent(meta.id, meta.label),
                                  )
                                }
                              >
                                {rowBusy
                                  ? "Connecting…"
                                  : info.status === "outdated"
                                    ? "Update"
                                    : "Connect"}
                              </Button>
                            )}
                          </div>
                        </div>
                        {replacing ? (
                          <div className="space-y-2 rounded-md border border-hairline bg-surface px-2.5 py-2">
                            <p className="text-[0.75rem] leading-snug text-ink-muted">
                              Overwrites your local edits in <PathText path={info.targetDir} /> with
                              Skill Atlas's bundled copy.
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                variant="primary"
                                aria-disabled={isBusy}
                                onClick={() => {
                                  setConfirmReplace(null);
                                  void runAction(meta.id, () =>
                                    connectDesktopAgent(meta.id, meta.label, true),
                                  );
                                }}
                              >
                                {rowBusy ? "Replacing…" : "Confirm replace"}
                              </Button>
                              <Button variant="ghost" onClick={() => setConfirmReplace(null)}>
                                Cancel
                              </Button>
                            </div>
                          </div>
                        ) : null}
                        {rowErrors[meta.id] ? (
                          <p
                            role="alert"
                            data-connect-error
                            className="pl-6 text-[0.78125rem] leading-snug text-ink-primary"
                          >
                            {rowErrors[meta.id]}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>

                {anyConnected ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-canvas px-3 py-2 text-[0.8125rem] text-ink-secondary">
                    <span className="min-w-0 flex-1 leading-snug">
                      Restart your agent, then ask:
                    </span>
                    <CopyButton wrap getText={() => VERIFY_CONNECTION_PROMPT}>
                      {VERIFY_CONNECTION_PROMPT}
                    </CopyButton>
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <CopyButton wrap getText={() => installSkillCommand()}>
                Copy install-skill command
              </CopyButton>
            </div>
          </div>
        </Fold>
      </div>
    </>
  );
}

const CLI_BINARY: Record<AgentBackendId, string> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  antigravity: "agy",
  gemini: "gemini",
};

function cliPathPlaceholder(id: AgentBackendId): string {
  const bin = CLI_BINARY[id];
  return desktop?.platform === "macos" || desktop?.platform === "linux"
    ? `/usr/local/bin/${bin}`
    : `C:\\Tools\\${bin}.exe`;
}

function ChatAgent({ view }: { view: ConfigView | undefined }) {
  const backends = useBackendsQuery();
  const chosen = useChatAgent((state) => state.backend);
  const chosenModel = useChatAgent((state) => state.model);
  const switchAgent = useChatStore((state) => state.switchAgent);
  const [customFor, setCustomFor] = useState<AgentBackendId>("claude");
  const [customPath, setCustomPath] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  const [moreAgentsOpen, setMoreAgentsOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [saveError, setSaveError] = useState<{
    etag: string | undefined;
    message: string;
    backend: AgentBackendId;
    model: string | null;
  } | null>(null);

  const list = backends.data?.backends ?? [];
  const installed = list.filter((item) => item.supported);
  const unsupported = list.filter((item) => item.installed && !item.supported);
  const unsupportedIds = new Set(unsupported.map((item) => item.id));
  const missing = list.filter((item) => !item.installed);
  const rawActive = chosen ?? backends.data?.active.backend ?? null;
  // Never show a Model dropdown unless a supported agent is actually active.
  const active = installed.some((item) => item.id === rawActive) ? rawActive : null;
  const models = useModelsQuery(active);
  const model =
    (chosen ? chosenModel : null) ?? backends.data?.active.model ?? models.data?.default ?? null;
  const visibleSaveError = saveError && saveError.etag === view?.etag ? saveError : null;

  const pick = async (backend: AgentBackendId, nextModel: string | null) => {
    const prevChosen = chosen;
    const prevChosenModel = chosenModel;
    setSaveError(null);
    switchAgent(backend, nextModel);
    const refusal = await saveConfig(
      { chat: { backend, model: nextModel } },
      `Chat uses ${AGENT_SHORT_NAME[backend]}${nextModel ? ` · ${nextModel}` : ""}`,
    );
    if (refusal) {
      useChatAgent.getState().choose(prevChosen, prevChosenModel);
      setSaveError({ etag: view?.etag, message: refusal.error, backend, model: nextModel });
    }
  };

  const otherInstalls = AGENT_INSTALLS.filter((item) => !unsupportedIds.has(item.id));

  return (
    <>
      {backends.isPending ? (
        <p className="text-[0.8125rem] text-ink-muted">Looking for agent CLIs…</p>
      ) : installed.length === 0 ? (
        unsupported.length > 0 ? (
          <div className="space-y-2">
            <p className="text-[0.8125rem] leading-snug text-ink-secondary">
              Found{" "}
              {unsupported
                .map((item) => `${item.label}${item.version ? ` ${item.version}` : ""}`)
                .join(", ")}
              , which needs an update to power in-app Chat.
            </p>
            <ul
              aria-label="Installed agents that need an update"
              className="divide-y divide-hairline rounded-lg border border-edge bg-canvas"
            >
              {unsupported.map((item) => {
                const install = AGENT_INSTALLS.find((entry) => entry.id === item.id);
                return (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[0.8125rem]"
                  >
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <ProviderLogo provider={item.id} size={14} className="shrink-0" />
                      <span className="min-w-0">
                        <span className="font-medium text-ink-primary">{item.label}</span>
                        {item.version ? (
                          <span className="ml-1.5 font-mono text-[0.75rem] text-ink-muted">
                            {item.version}
                          </span>
                        ) : null}
                        {item.reason ? (
                          <span className="block text-[0.75rem] text-ink-muted">{item.reason}</span>
                        ) : null}
                      </span>
                    </span>
                    {install ? (
                      <a
                        href={install.url}
                        target="_blank"
                        rel="noreferrer"
                        className="pressable inline-flex min-h-[min(2rem,36px)] shrink-0 items-center gap-1 rounded-md border border-control-edge bg-surface px-2.5 text-[0.78125rem] font-medium text-ink-primary hover:border-ink-primary touch:min-h-[44px]"
                      >
                        Update {item.label}
                        <ExternalLink size={12} aria-hidden />
                      </a>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {otherInstalls.length > 0 ? (
              <div>
                <button
                  type="button"
                  aria-expanded={moreAgentsOpen}
                  aria-controls="prefs-other-agents"
                  className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
                  onClick={() => setMoreAgentsOpen(!moreAgentsOpen)}
                >
                  <ChevronRight
                    size={13}
                    aria-hidden
                    className={`transition-transform duration-(--dur-mid) ease-out-soft ${moreAgentsOpen ? "rotate-90" : ""}`}
                  />
                  Or install another agent
                </button>
                <Fold open={moreAgentsOpen} id="prefs-other-agents">
                  <div className="flex flex-wrap gap-1.5 pt-1.5">
                    {otherInstalls.map((item) => (
                      <a
                        key={item.id}
                        href={item.url}
                        target="_blank"
                        rel="noreferrer"
                        className="pressable inline-flex min-h-[min(2rem,36px)] items-center gap-1.5 rounded-md border border-control-edge bg-canvas px-2.5 py-1 text-[0.78125rem] font-medium text-ink hover:border-ink-primary hover:text-ink-primary touch:min-h-[44px]"
                      >
                        <ProviderLogo provider={item.id} size={13} />
                        Get {item.label}
                        <ExternalLink size={11} aria-hidden />
                      </a>
                    ))}
                  </div>
                </Fold>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-[0.8125rem] leading-snug text-ink-secondary">
              No supported agent CLI was found for in-app Chat. Install one below, or point Skill
              Atlas at an existing executable.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {AGENT_INSTALLS.map((item) => (
                <a
                  key={item.id}
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="pressable inline-flex min-h-[min(2rem,36px)] items-center gap-1.5 rounded-md border border-control-edge bg-canvas px-2.5 py-1 text-[0.78125rem] font-medium text-ink hover:border-ink-primary hover:text-ink-primary touch:min-h-[44px]"
                >
                  <ProviderLogo provider={item.id} size={13} />
                  Get {item.label}
                  <ExternalLink size={11} aria-hidden />
                </a>
              ))}
            </div>
          </div>
        )
      ) : (
        <RadioGroup
          aria-label="Chat agent"
          value={active ?? ""}
          onValueChange={(next) => {
            const backend = String(next) as AgentBackendId;
            if (backend !== active) void pick(backend, null);
          }}
          className="space-y-0.5"
        >
          {installed.map((item) => (
            <label
              key={item.id}
              htmlFor={`prefs-chat-agent-${item.id}`}
              className="group pressable flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-surface-elevated"
            >
              <Radio.Root
                id={`prefs-chat-agent-${item.id}`}
                value={item.id}
                className="group inline-flex items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
              >
                <RadioMark />
              </Radio.Root>
              <ProviderLogo provider={item.id} size={14} className="shrink-0" />
              <span className="min-w-0 flex-1 text-[0.875rem] text-ink-primary">{item.label}</span>
              <span className="font-mono text-[0.75rem] text-ink-muted">{item.version ?? ""}</span>
              {item.keepsLocalLogs ? (
                <span className="text-[0.75rem] text-ink-muted max-sm:hidden">
                  Keeps local logs
                </span>
              ) : null}
            </label>
          ))}
        </RadioGroup>
      )}
      {installed.length > 0 && unsupported.length > 0 ? (
        <ul
          aria-label="Installed agents that need an update"
          className="space-y-1 rounded-md border border-hairline bg-canvas px-3 py-2 text-[0.78125rem] text-ink-secondary"
        >
          {unsupported.map((item) => {
            const install = AGENT_INSTALLS.find((entry) => entry.id === item.id);
            return (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1">
                  <span className="font-medium text-ink-primary">{item.label}</span>
                  {item.version ? ` (${item.version})` : ""}
                  {item.reason ? ` · ${item.reason}` : " · update needed"}
                </span>
                {install ? (
                  <a
                    href={install.url}
                    target="_blank"
                    rel="noreferrer"
                    className="pressable inline-flex min-h-[min(2rem,36px)] items-center gap-1 rounded-md px-2 font-medium text-ink-primary hover:bg-surface-elevated touch:min-h-[44px]"
                  >
                    Update
                    <ExternalLink size={11} aria-hidden />
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {visibleSaveError ? (
        <div
          role="alert"
          data-chat-save-error
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-edge bg-canvas px-3 py-2 text-[0.78125rem] text-ink-primary"
        >
          <span className="min-w-0 flex-1">
            Could not save Chat agent: {visibleSaveError.message}
          </span>
          <Button onClick={() => void pick(visibleSaveError.backend, visibleSaveError.model)}>
            Retry
          </Button>
        </div>
      ) : null}
      {active && models.data && models.data.models.length > 0 ? (
        <label className={`${ROW} text-[0.8125rem] text-ink-secondary`}>
          <span className="w-14 shrink-0">Model</span>
          <select
            value={model ?? ""}
            className="min-h-[min(2rem,40px)] min-w-0 flex-1 rounded-md border border-control-edge bg-canvas px-2 text-[0.8125rem] text-ink-primary outline-none focus:border-ink-primary touch:min-h-[44px]"
            onChange={(event) => void pick(active, event.target.value || null)}
          >
            {model === null ? <option value="">Default</option> : null}
            {models.data.models.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={customOpen}
          aria-controls="prefs-cli-path"
          className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => {
            const next = !customOpen;
            if (next && missing.length > 0 && !missing.some((item) => item.id === customFor)) {
              setCustomFor(missing[0]!.id);
            }
            setCustomOpen(next);
          }}
        >
          <ChevronRight
            size={13}
            aria-hidden
            className={`transition-transform duration-(--dur-mid) ease-out-soft ${customOpen ? "rotate-90" : ""}`}
          />
          {missing.length > 0
            ? `Not found: ${missing.map((item) => item.label).join(", ")} · Custom path`
            : "Use a CLI at a custom path"}
        </button>
        <Button
          variant="ghost"
          className="ml-auto"
          aria-disabled={checking}
          onClick={() => {
            if (checking) return;
            setChecking(true);
            void refreshBackends().finally(() => setChecking(false));
          }}
        >
          <RefreshCw size={13} aria-hidden />
          {checking ? "Checking…" : "Check again"}
        </Button>
      </div>
      <Fold open={customOpen} id="prefs-cli-path">
        <form
          className="space-y-1.5 pb-1"
          onSubmit={(event) => {
            event.preventDefault();
            const path = customPath.trim();
            if (path === "") {
              setCustomError("Type the full path of the program.");
              return;
            }
            void saveCliPath(customFor, path).then((refusal) => {
              setCustomError(refusal ? refusal.error : null);
              if (!refusal) setCustomPath("");
            });
          }}
        >
          <div className="flex flex-wrap gap-1.5">
            <select
              aria-label="Agent"
              value={customFor}
              className="min-h-[min(2rem,40px)] rounded-md border border-control-edge bg-canvas px-2 text-[0.8125rem] text-ink-primary outline-none focus:border-ink-primary touch:min-h-[44px]"
              onChange={(event) => setCustomFor(event.target.value as AgentBackendId)}
            >
              {AGENT_INSTALLS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
            <input
              type="text"
              aria-label="Path of the CLI program"
              spellCheck={false}
              value={customPath}
              placeholder={cliPathPlaceholder(customFor)}
              className="min-h-[min(2rem,40px)] min-w-0 flex-1 basis-40 rounded-md border border-control-edge bg-canvas px-2.5 font-mono text-[0.8125rem] text-ink-primary outline-none placeholder:font-sans placeholder:text-ink-muted focus:border-ink-primary touch:min-h-[44px]"
              onChange={(event) => setCustomPath(event.target.value)}
            />
            <Button type="submit" variant="primary">
              Save
            </Button>
          </div>
          {customError ? (
            <p role="alert" className="text-[0.78125rem] text-ink-primary">
              {customError}
            </p>
          ) : null}
          {view?.config.chat?.cliPaths && Object.keys(view.config.chat.cliPaths).length > 0 ? (
            <ul className="space-y-1">
              {Object.entries(view.config.chat.cliPaths).map(([id, path]) => (
                <li
                  key={id}
                  className="flex items-center gap-2 text-[0.78125rem] text-ink-secondary"
                >
                  <span className="shrink-0">{AGENT_SHORT_NAME[id as AgentBackendId] ?? id}</span>
                  <PathText path={path} className="min-w-0 truncate text-[0.75rem]" />
                  <IconButton
                    label={`Forget the ${id} path`}
                    size="sm"
                    onClick={() => void saveCliPath(id as AgentBackendId, null)}
                  >
                    <X size={13} aria-hidden />
                  </IconButton>
                </li>
              ))}
            </ul>
          ) : null}
        </form>
      </Fold>
    </>
  );
}

function Workspaces({ index, view }: { index: AtlasIndex; view: ConfigView | undefined }) {
  const active = useWorkspace((state) => state.active);
  const [removeError, setRemoveError] = useState<{
    etag: string | undefined;
    id: string;
    name: string;
    message: string;
  } | null>(null);
  const listed = index.atlas.workspaces ?? [];
  const inFile = configWorkspaces(view);
  const choices = [
    {
      id: GLOBAL_WORKSPACE,
      name: "Global",
      detail: "Your shared setup across all projects",
      isPath: false,
      removable: false,
      exists: true,
    },
    ...listed.map((item) => ({
      id: item.id,
      name: item.name,
      detail: item.path,
      isPath: true,
      removable: item.source === "config" && inFile.some((entry) => entry.id === item.id),
      exists: item.exists,
    })),
  ];
  const currentValue = listed.some((item) => item.id === active) ? active : GLOBAL_WORKSPACE;
  const visibleRemoveError = removeError && removeError.etag === view?.etag ? removeError : null;

  const remove = async (id: string, name: string) => {
    setRemoveError(null);
    if (active === id) leaveWorkspace();
    const refusal = await saveConfig(
      ({ workspaces = [], preferences }) => ({
        workspaces: workspaces.filter((entry) => entry.id !== id),
        ...(preferences?.defaultWorkspace === id
          ? { preferences: { defaultWorkspace: null } }
          : {}),
      }),
      `Removed project ${name}`,
    );
    if (!refusal) return;
    if (active === id) switchWorkspace(id);
    setRemoveError({
      etag: view?.etag,
      id,
      name,
      message: `Could not remove ${name}. ${refusal.error}`,
    });
  };

  return (
    <>
      <RadioGroup
        aria-label="Active workspace"
        value={currentValue}
        onValueChange={(next) => switchWorkspace(String(next))}
        className="space-y-1"
      >
        {choices.map((choice) => (
          <div key={choice.id} className="flex min-h-[44px] items-center gap-2">
            <label
              htmlFor={`prefs-workspace-${choice.id}`}
              className={`group pressable flex min-h-[44px] min-w-0 flex-1 items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-surface-elevated ${
                choice.exists ? "cursor-pointer" : "cursor-not-allowed opacity-60"
              }`}
            >
              <Radio.Root
                id={`prefs-workspace-${choice.id}`}
                value={choice.id}
                disabled={!choice.exists}
                className="group inline-flex shrink-0 items-center justify-center rounded-full outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-primary"
              >
                <RadioMark />
              </Radio.Root>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="truncate text-[0.875rem] text-ink-primary">{choice.name}</span>
                  {!choice.exists ? (
                    <span className="shrink-0 rounded border border-control-edge px-1.5 py-[1px] text-[0.6875rem] font-medium text-ink-secondary">
                      Missing
                    </span>
                  ) : null}
                </span>
                <span
                  className={`truncate text-[0.75rem] text-ink-muted ${choice.isPath ? "font-mono" : "font-sans"}`}
                >
                  {choice.detail}
                </span>
              </span>
            </label>
            {choice.removable ? (
              <IconButton
                label={`Remove ${choice.name}`}
                size="sm"
                onClick={() => void remove(choice.id, choice.name)}
              >
                <X size={14} aria-hidden />
              </IconButton>
            ) : null}
          </div>
        ))}
      </RadioGroup>
      {visibleRemoveError ? (
        <div
          role="alert"
          data-workspace-error
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-edge bg-canvas px-3 py-2 text-[0.78125rem] text-ink-primary"
        >
          <span className="min-w-0 flex-1">{visibleRemoveError.message}</span>
          <Button onClick={() => void remove(visibleRemoveError.id, visibleRemoveError.name)}>
            Retry
          </Button>
        </div>
      ) : null}
      <PathField
        id="prefs-project-path"
        label="Add project folder"
        placeholder="~/Projects/my-app"
        action="Add"
        hint={(probe) =>
          probe.kind === "project" || probe.markers.length > 0 ? "Adds a project workspace" : null
        }
        mismatchHint={(probe) =>
          probe.kind === "skills-folder"
            ? "This looks like a skill folder. Add it under Skill folders below."
            : null
        }
        acceptSuggestion={(kind) => kind === "project"}
        onAdd={(path) => addWorkspace(path, (id) => switchWorkspace(id))}
      />
    </>
  );
}

function Looks({
  index,
  view,
  initiallyLookedOpen,
}: {
  index: AtlasIndex;
  view: ConfigView | undefined;
  initiallyLookedOpen: boolean;
}) {
  const [looking, setLooking] = useState(initiallyLookedOpen);
  const [prevInit, setPrevInit] = useState(initiallyLookedOpen);
  if (initiallyLookedOpen !== prevInit) {
    setPrevInit(initiallyLookedOpen);
    if (initiallyLookedOpen) setLooking(true);
  }
  const [removeError, setRemoveError] = useState<{
    etag: string | undefined;
    message: string;
  } | null>(null);
  const roots = index.atlas.skillRoots ?? [];
  const added = view?.config.roots?.skills ?? [];
  const visibleRemoveError = removeError && removeError.etag === view?.etag ? removeError : null;

  const removeRoot = async (entry: string, label: string) => {
    setRemoveError(null);
    const refusal = await saveConfig(
      ({ roots }) => ({
        roots: { skills: (roots?.skills ?? []).filter((item) => item !== entry) },
      }),
      `Removed ${label}`,
    );
    if (refusal) {
      setRemoveError({ etag: view?.etag, message: `Could not remove ${label}. ${refusal.error}` });
    }
  };

  return (
    <>
      {roots.length > 0 ? (
        <ul aria-label="Skill folders" className="divide-y divide-hairline">
          {roots.map((root) => {
            const entry = added.find((item) => item === root.label || item === root.path);
            return (
              <li key={root.id} className={`${ROW} text-[0.8125rem]`}>
                <span className="min-w-0 flex-1 text-ink-primary">
                  <PathText path={root.label} />
                </span>
                <span className="shrink-0 text-[0.75rem] text-ink-muted">
                  {entry !== undefined ? "added" : root.origin === "workspace" ? "project" : "auto"}
                </span>
                {entry !== undefined ? (
                  <IconButton
                    label={`Remove ${root.label}`}
                    size="sm"
                    onClick={() => void removeRoot(entry, root.label)}
                  >
                    <X size={13} aria-hidden />
                  </IconButton>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[0.8125rem] text-ink-muted">No skill folders mapped yet.</p>
      )}
      {visibleRemoveError ? (
        <p role="alert" className="text-[0.78125rem] text-ink-primary">
          {visibleRemoveError.message}
        </p>
      ) : null}
      <PathField
        id="prefs-skill-path"
        label="Add a skill folder"
        placeholder="~/dotfiles/skills"
        action="Add"
        hint={(probe) => (probe.skills > 0 ? "Adds a skill folder" : null)}
        mismatchHint={(probe) =>
          probe.kind === "project"
            ? "This looks like a project workspace. Add it under Projects above."
            : null
        }
        onAdd={(path) => addSkillFolder(path)}
      />
      <button
        id="prefs-looked-toggle"
        type="button"
        aria-expanded={looking}
        aria-controls="prefs-looked"
        className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
        onClick={() => setLooking(!looking)}
      >
        <ChevronRight
          size={13}
          aria-hidden
          className={`transition-transform duration-(--dur-mid) ease-out-soft ${looking ? "rotate-90" : ""}`}
        />
        Everywhere Skill Atlas looked
      </button>
      <Fold open={looking} id="prefs-looked">
        <WhereWeLooked />
      </Fold>
    </>
  );
}

function Checks({
  index,
  view,
  initiallyOpen,
}: {
  index: AtlasIndex;
  view: ConfigView | undefined;
  initiallyOpen: boolean;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const [prevInit, setPrevInit] = useState(initiallyOpen);
  if (initiallyOpen !== prevInit) {
    setPrevInit(initiallyOpen);
    if (initiallyOpen) setExpanded(true);
  }
  const [toggleError, setToggleError] = useState<{
    etag: string | undefined;
    message: string;
  } | null>(null);
  if (!view) return <p className="text-[0.8125rem] text-ink-muted">Reading…</p>;
  const disabled = view.config.audit?.disabledRules ?? [];
  const rules = view.rules.filter(isOptional);
  const enabledCount = rules.filter((rule) => !disabled.includes(rule.id)).length;
  const open = (id: string) =>
    index.atlas.findings.filter((finding) => finding.rule === id && !finding.dismissed).length;
  const visibleToggleError = toggleError && toggleError.etag === view.etag ? toggleError : null;

  const grouped = new Map<string, RuleInfo[]>();
  for (const rule of rules) {
    const group = checkGroupName(rule.id);
    const list = grouped.get(group);
    if (list) list.push(rule);
    else grouped.set(group, [rule]);
  }

  return (
    <>
      <button
        type="button"
        data-checks-toggle
        aria-expanded={expanded}
        aria-controls="prefs-optional-checks-list"
        className="pressable flex min-h-[44px] w-full items-center justify-between gap-2 rounded-lg border border-hairline bg-canvas px-3 py-2 text-left text-[0.8125rem] hover:border-control-edge"
        onClick={() => setExpanded(!expanded)}
      >
        <span className="flex items-center gap-1.5 font-medium text-ink-primary">
          <ChevronRight
            size={14}
            aria-hidden
            className={`transition-transform duration-(--dur-mid) ease-out-soft ${expanded ? "rotate-90" : ""}`}
          />
          {expanded ? "Hide optional checks" : "Customize optional checks"}
        </span>
        <span className="text-[0.75rem] text-ink-muted tabular-nums">
          {enabledCount} of {rules.length} on
        </span>
      </button>
      {visibleToggleError ? (
        <p role="alert" className="text-[0.78125rem] text-ink-primary">
          {visibleToggleError.message}
        </p>
      ) : null}
      <Fold open={expanded} id="prefs-optional-checks-list">
        <div className="space-y-3 pt-2">
          {[...grouped.entries()].map(([groupTitle, groupRules]) => (
            <div key={groupTitle} className="space-y-0.5">
              <h4 className="px-1 text-[0.75rem] font-medium text-ink-muted">{groupTitle}</h4>
              <ul className="space-y-0.5">
                {groupRules.map((rule) => {
                  const on = !disabled.includes(rule.id);
                  const count = open(rule.id);
                  const labelId = `prefs-rule-${rule.id}`;
                  return (
                    <li key={rule.id}>
                      <label
                        htmlFor={`prefs-rule-switch-${rule.id}`}
                        className="flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-surface-elevated"
                      >
                        <ToggleSwitch
                          id={`prefs-rule-switch-${rule.id}`}
                          checked={on}
                          labelledBy={labelId}
                          dataAttr={{ "data-rule-switch": rule.id }}
                          onCheckedChange={(next) => {
                            setToggleError(null);
                            void saveConfig(
                              ({ audit }) => {
                                const others = (audit?.disabledRules ?? []).filter(
                                  (id) => id !== rule.id,
                                );
                                return {
                                  audit: { disabledRules: next ? others : [...others, rule.id] },
                                };
                              },
                              next
                                ? `${rule.id} check on`
                                : `${rule.id} check off${count > 0 ? ` · ${count} hidden` : ""}`,
                            ).then((refusal) => {
                              if (refusal) {
                                setToggleError({
                                  etag: view.etag,
                                  message: `Could not update ${rule.id}: ${refusal.error}`,
                                });
                              }
                            });
                          }}
                        />
                        <span
                          id={labelId}
                          className="min-w-0 flex-1 text-[0.8125rem] leading-snug text-ink-primary"
                        >
                          {rule.description}
                          <span className="block font-mono text-[0.71875rem] text-ink-muted">
                            {rule.id}
                          </span>
                        </span>
                        {count > 0 ? (
                          <span className="shrink-0 text-[0.75rem] text-ink-muted tabular-nums">
                            {count} open
                          </span>
                        ) : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </Fold>
    </>
  );
}

function desktopSummary(state: DesktopState): { title: string; detail: string } {
  if (!state.serverRunning) {
    return {
      title: "Local server is stopped",
      detail: "Start it below to resume scanning.",
    };
  }
  if (!state.ownsServer) {
    return state.standaloneAutostart
      ? {
          title: "Running from a separate login task",
          detail:
            "Closing leaves that server running. Switch to tray app to manage it from one icon.",
        }
      : {
          title: "Connected to an external server",
          detail: "Started outside this app. Closing leaves it running.",
        };
  }
  if (state.keepInTray) {
    return {
      title: state.startAtLogin ? "Running in tray · starts at login" : "Running in tray",
      detail: "Close hides to tray. Quit from the tray menu to stop.",
    };
  }
  return {
    title: "Runs while window is open",
    detail: "Closing stops the app and server.",
  };
}

function DesktopUpdates() {
  const query = useUpdateStatusQuery();
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!desktop?.checkForUpdate) return null;
  const status = query.data;
  const available = status?.available ?? null;

  const checkNow = async () => {
    if (busy !== null) return;
    setBusy("check");
    setError(null);
    const result = await checkDesktopUpdate();
    setBusy(null);
    if (result.error) setError(result.error);
  };

  const installNow = async () => {
    if (busy !== null) return;
    setBusy("install");
    setError(null);
    const problem = await installDesktopUpdate();
    setBusy(null);
    if (problem) setError(problem);
  };

  return (
    <div
      data-desktop-updates
      className="space-y-2 rounded-lg border border-hairline bg-canvas px-3 py-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-[0.84375rem] font-medium text-ink-primary">App updates</span>
            {status ? (
              <span className="font-mono text-[0.75rem] text-ink-muted">
                v{status.currentVersion}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-[0.75rem] leading-snug text-ink-muted">
            {query.isPending
              ? "Checking for updates…"
              : !status
                ? "Could not check for updates."
                : !status.configured
                  ? "In-app updates activate once public releases and signing are configured."
                  : available
                    ? `Version v${available.version} is ready to install.`
                    : "Up to date."}
          </p>
          {available?.notes ? (
            <p className="mt-1 line-clamp-2 text-[0.75rem] leading-snug text-ink-secondary">
              {available.notes}
            </p>
          ) : null}
        </div>
        {status?.configured ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {available ? (
              <Button
                variant="primary"
                aria-disabled={busy !== null}
                onClick={() => void installNow()}
              >
                {busy === "install" ? "Updating…" : `Update to v${available.version} & restart`}
              </Button>
            ) : null}
            <Button
              variant={available ? "ghost" : "secondary"}
              aria-disabled={busy !== null}
              onClick={() => void checkNow()}
            >
              {busy === "check" ? "Checking…" : "Check for updates"}
            </Button>
          </div>
        ) : !query.isPending && !status ? (
          <Button variant="secondary" aria-disabled={busy !== null} onClick={() => void checkNow()}>
            {busy === "check" ? "Checking…" : "Check again"}
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" data-desktop-update-error className="text-[0.78125rem] text-ink-primary">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DesktopSettings() {
  const query = useDesktopStateQuery();
  const [busy, setBusy] = useState<"tray" | "login" | "switch" | "start" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const traySwitchRef = useRef<HTMLButtonElement | null>(null);
  const state = query.data;

  const run = async (
    kind: "tray" | "login" | "switch" | "start",
    task: () => Promise<string | null>,
    focusTrayOnSuccess = false,
  ) => {
    if (busy !== null) return;
    setBusy(kind);
    setError(null);
    const problem = await task();
    setBusy(null);
    if (problem) {
      setError(problem);
    } else if (focusTrayOnSuccess) {
      traySwitchRef.current?.focus();
    }
  };

  const openInBrowser = (
    <div className="flex flex-wrap gap-2 pt-0.5">
      <Button
        onClick={() => {
          void desktop
            ?.openInBrowser()
            .catch((cause: unknown) => reportError("open-browser", cause));
        }}
      >
        <ExternalLink size={14} aria-hidden />
        Open in browser
      </Button>
    </div>
  );

  if (query.isPending) {
    return (
      <>
        <p className="text-[0.8125rem] text-ink-muted">Reading desktop settings…</p>
        {openInBrowser}
      </>
    );
  }
  if (!state) {
    return (
      <>
        <div className="space-y-2">
          <p role="alert" className="text-[0.8125rem] text-ink-primary">
            Could not read desktop settings.
          </p>
          <Button onClick={() => void query.refetch()}>Try again</Button>
        </div>
        {openInBrowser}
      </>
    );
  }

  const serverStopped = !state.serverRunning;
  const blockedByStandalone = state.serverRunning && !state.ownsServer && state.standaloneAutostart;
  const summary = desktopSummary(state);

  return (
    <>
      {serverStopped ? (
        <div
          data-desktop-stopped=""
          className="space-y-2 rounded-lg border border-edge bg-canvas px-3 py-2.5"
        >
          <p className="text-[0.84375rem] font-medium text-ink-primary">{summary.title}</p>
          <p className="text-[0.78125rem] leading-snug text-ink-secondary">
            Starts the server without changing tray or login settings.
          </p>
          <div className="flex flex-wrap gap-2 pt-0.5">
            <Button
              variant="primary"
              aria-disabled={busy !== null || undefined}
              onClick={() => void run("start", startDesktopLocalServer, true)}
            >
              {busy === "start" ? "Starting…" : "Start local server"}
            </Button>
            {state.standaloneAutostart ? (
              <Button
                aria-disabled={busy !== null || undefined}
                onClick={() => void run("switch", switchDesktopToTrayOwner, true)}
              >
                {busy === "switch" ? "Switching…" : "Switch to tray app"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : blockedByStandalone ? (
        <div
          data-desktop-standalone=""
          className="space-y-2 rounded-lg border border-edge bg-canvas px-3 py-2.5"
        >
          <p className="text-[0.84375rem] font-medium text-ink-primary">{summary.title}</p>
          <p className="text-[0.78125rem] leading-snug text-ink-secondary">
            Closing leaves that server running. Switching replaces the login task and enables tray
            mode and login startup.
          </p>
          <Button
            variant="primary"
            aria-disabled={busy !== null || undefined}
            onClick={() => void run("switch", switchDesktopToTrayOwner, true)}
          >
            {busy === "switch" ? "Switching…" : "Switch to tray app"}
          </Button>
        </div>
      ) : (
        <div
          data-desktop-status-summary
          {...(!state.ownsServer ? { "data-desktop-external": "" } : {})}
          className="rounded-lg border border-hairline bg-canvas px-3 py-2.5"
        >
          <p className="text-[0.84375rem] font-medium text-ink-primary">{summary.title}</p>
          <p className="mt-0.5 text-[0.78125rem] leading-snug text-ink-secondary">
            {summary.detail}
          </p>
        </div>
      )}

      <ul className="space-y-1">
        <li>
          <label
            htmlFor="prefs-desktop-tray-switch"
            className="flex min-h-[44px] cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-surface-elevated"
          >
            <ToggleSwitch
              id="prefs-desktop-tray-switch"
              buttonRef={traySwitchRef}
              checked={state.keepInTray}
              ariaDisabled={busy !== null}
              labelledBy="prefs-desktop-tray-label"
              describedBy="prefs-desktop-tray-desc"
              dataAttr={{ "data-desktop-switch": "keepInTray" }}
              onCheckedChange={(next) => void run("tray", () => setDesktopKeepInTray(next))}
            />
            <span className="min-w-0 flex-1 leading-snug">
              <span
                id="prefs-desktop-tray-label"
                className="block text-[0.8125rem] font-medium text-ink-primary"
              >
                Keep running in tray
              </span>
              <span id="prefs-desktop-tray-desc" className="block text-[0.75rem] text-ink-muted">
                {state.ownsServer
                  ? "Hide to tray on window close."
                  : "Applies once this app owns the server."}
              </span>
            </span>
          </label>
        </li>
        <li>
          <label
            htmlFor="prefs-desktop-login-switch"
            className={`flex min-h-[44px] items-center gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-surface-elevated ${
              blockedByStandalone ? "cursor-not-allowed opacity-60" : "cursor-pointer"
            }`}
          >
            <ToggleSwitch
              id="prefs-desktop-login-switch"
              checked={state.startAtLogin}
              disabled={blockedByStandalone}
              ariaDisabled={busy !== null}
              labelledBy="prefs-desktop-login-label"
              describedBy="prefs-desktop-login-desc"
              dataAttr={{ "data-desktop-switch": "startAtLogin" }}
              onCheckedChange={(next) => void run("login", () => setDesktopStartAtLogin(next))}
            />
            <span className="min-w-0 flex-1 leading-snug">
              <span
                id="prefs-desktop-login-label"
                className="block text-[0.8125rem] font-medium text-ink-primary"
              >
                Start at login
              </span>
              <span id="prefs-desktop-login-desc" className="block text-[0.75rem] text-ink-muted">
                {blockedByStandalone
                  ? "Use Switch to tray app above first."
                  : "Launch minimized in the tray at sign-in."}
              </span>
            </span>
          </label>
        </li>
      </ul>
      {error ? (
        <p role="alert" data-desktop-error="" className="text-[0.78125rem] text-ink-primary">
          {error}
        </p>
      ) : null}
      <DesktopUpdates />
      {openInBrowser}
    </>
  );
}

/** Shows the newest toast inside Preferences so confirmations and errors are never hidden behind the scrim. */
function UndoBar({ onAfterUndo }: { onAfterUndo: () => void }) {
  const { toasts } = Toast.useToastManager<{ undoKey?: string }>();
  const toast = toasts.findLast((item) => !item.limited && item.transitionStatus !== "ending");
  if (!toast) return null;
  const canUndo = toast.data?.undoKey === "config";
  const actionClick = toast.actionProps?.onClick;
  const actionLabel = toast.actionProps?.children;
  const isError = toast.type === "error";
  return (
    <div
      {...(canUndo ? { "data-prefs-undo": "" } : { "data-prefs-status": "" })}
      role={isError ? "alert" : "status"}
      className="flex shrink-0 items-center gap-2 border-t border-hairline bg-canvas px-5 py-2 text-[0.8125rem] text-ink-secondary"
    >
      <div className="min-w-0 flex-1">
        <span
          className={`block font-medium text-ink-primary ${
            isError ? "line-clamp-2 [overflow-wrap:anywhere]" : "truncate"
          }`}
        >
          {toast.title}
        </span>
        {toast.description ? (
          <span
            className={`block text-[0.75rem] leading-snug text-ink-secondary ${
              isError ? "line-clamp-3 [overflow-wrap:anywhere]" : "truncate"
            }`}
          >
            {toast.description}
          </span>
        ) : null}
      </div>
      {canUndo ? (
        <Button
          aria-keyshortcuts="Control+Z"
          onClick={() => {
            undoLatest();
            onAfterUndo();
          }}
        >
          Undo
        </Button>
      ) : actionClick && actionLabel ? (
        <Button onClick={(event) => actionClick(event)}>{actionLabel}</Button>
      ) : null}
    </div>
  );
}

/** Where a link asked Preferences to open, or its title. */
function landing(section: PreferencesSection | null): HTMLElement | null {
  if (section === "workspaces") return document.getElementById("prefs-project-path");
  if (section === "looks") return document.getElementById("prefs-skill-path");
  if (section === "looked") return document.getElementById("prefs-looked-toggle");
  if (section) return document.getElementById(`prefs-${section}`);
  return document.getElementById("prefs-title");
}

function scrollInsideViewport(
  viewport: HTMLElement | null,
  target: HTMLElement | null,
  smooth: boolean,
): void {
  if (!viewport || !target || !viewport.contains(target)) return;
  const offset =
    target.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
  viewport.scrollTo({
    top: Math.max(0, offset - 12),
    behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
  });
}

const NAV_ITEMS: readonly { id: NavSectionId; label: string; desktopOnly?: boolean }[] = [
  { id: "chat", label: "Chat" },
  { id: "looks", label: "Folders" },
  { id: "workspaces", label: "Projects" },
  { id: "desktop", label: "Desktop", desktopOnly: true },
  { id: "checks", label: "Checks" },
  { id: "agent", label: "CLI & agents" },
];

/**
 * The few settings that are a person's to choose. Every change saves at once and can be undone;
 * on a phone it is a sheet from the bottom.
 */
export function Preferences({ index }: { index: AtlasIndex }) {
  const open = useUi((state) => state.preferencesOpen);
  const section = useUi((state) => state.preferencesSection);
  const close = useUi((state) => state.closePreferences);
  const config = useConfigQuery();
  const view = config.data;
  const [backupPath, setBackupPath] = useState<string | null>(null);
  const [activeSection, setActiveSection] = useState<NavSectionId>(() => navSectionFor(section));
  const openKey = `${open}:${section ?? ""}`;
  const [prevOpenKey, setPrevOpenKey] = useState(openKey);
  if (openKey !== prevOpenKey) {
    setPrevOpenKey(openKey);
    if (open) setActiveSection(navSectionFor(section));
  }
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const pinnedSection = useRef<NavSectionId | null>(null);
  const pinnedTargetId = useRef<string | null>(null);
  const visibleNav = NAV_ITEMS.filter((item) => !item.desktopOnly || desktop !== null);

  const setPin = useCallback((id: NavSectionId | null, targetId: string | null) => {
    pinnedSection.current = id;
    pinnedTargetId.current = targetId;
    if (viewportRef.current) {
      viewportRef.current.style.overflowAnchor = id === null ? "" : "none";
    }
  }, []);

  // Re-align a pinned section when async queries above it (Chat CLIs, Desktop state) grow the page;
  // any user interaction inside the scroll root releases the pin immediately so scrolling or
  // expanding a disclosure never jumps back.
  const attachViewport = useCallback(
    (node: HTMLDivElement | null) => {
      viewportRef.current = node;
      if (!node) return undefined;
      node.style.overflowAnchor = pinnedSection.current === null ? "" : "none";
      const content = node.firstElementChild;
      const root = node.parentElement ?? node;
      const releasePin = () => {
        if (pinnedSection.current !== null) setPin(null, null);
      };
      root.addEventListener("wheel", releasePin, { passive: true });
      root.addEventListener("pointerdown", releasePin, { passive: true });
      root.addEventListener("touchstart", releasePin, { passive: true });
      node.addEventListener("keydown", releasePin, { passive: true });
      const observer =
        content instanceof HTMLElement
          ? new ResizeObserver(() => {
              const targetId = pinnedTargetId.current;
              if (pinnedSection.current === null || targetId === null) return;
              const target = document.getElementById(targetId);
              scrollInsideViewport(node, target, false);
            })
          : null;
      if (observer && content instanceof HTMLElement) observer.observe(content);
      return () => {
        observer?.disconnect();
        root.removeEventListener("wheel", releasePin);
        root.removeEventListener("pointerdown", releasePin);
        root.removeEventListener("touchstart", releasePin);
        node.removeEventListener("keydown", releasePin);
      };
    },
    [setPin],
  );

  const revealNavItem = (id: NavSectionId) => {
    navRef.current
      ?.querySelector<HTMLElement>(`[data-prefs-nav="${id}"]`)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const jumpTo = (id: NavSectionId) => {
    setPin(id, `prefs-${id}`);
    setActiveSection(id);
    revealNavItem(id);
    const target = document.getElementById(`prefs-${id}`);
    scrollInsideViewport(viewportRef.current, target, true);
    target?.focus({ preventScroll: true });
  };

  const reviewConfigHealth = () => {
    setPin(null, null);
    const target = document.getElementById("prefs-config-health");
    scrollInsideViewport(viewportRef.current, target, true);
    target?.focus({ preventScroll: true });
  };

  const syncActiveOnScroll = () => {
    const viewport = viewportRef.current;
    if (!viewport || pinnedSection.current !== null) return;
    const atBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 4;
    let current: NavSectionId = visibleNav[0]?.id ?? "chat";
    if (atBottom && visibleNav.length > 0) {
      current = visibleNav[visibleNav.length - 1]!.id;
    } else {
      const viewportTop = viewport.getBoundingClientRect().top;
      for (const item of visibleNav) {
        const el = document.getElementById(`prefs-${item.id}`);
        if (el && el.getBoundingClientRect().top - viewportTop <= 64) {
          current = item.id;
        }
      }
    }
    if (current !== activeSection) setActiveSection(current);
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="overlay-backdrop fixed inset-x-0 top-[var(--desktop-titlebar-height,0px)] bottom-0 z-40" />
        <Dialog.Popup
          aria-labelledby="prefs-title"
          data-preferences
          initialFocus={() => {
            const initial = navSectionFor(section);
            const target = landing(section);
            setPin(section ? initial : null, section ? (target?.id ?? `prefs-${initial}`) : null);
            scrollInsideViewport(viewportRef.current, target, false);
            revealNavItem(initial);
            return target;
          }}
          finalFocus={() =>
            preferencesOriginElement() ??
            document.querySelector<HTMLElement>('[data-map-toolbar] [aria-label="Preferences"]') ??
            document.querySelector<HTMLElement>('[aria-label^="Theme:"]') ??
            false
          }
          className="overlay-popup fixed z-50 flex flex-col overflow-clip border border-edge bg-surface shadow-dialog outline-none max-md:inset-x-0 max-md:bottom-0 max-md:h-[min(92dvh,calc(100dvh-var(--desktop-titlebar-height,0px)-8px))] max-md:rounded-t-xl md:top-[max(calc(var(--desktop-titlebar-height,0px)+8px),min(8dvh,64px))] md:left-1/2 md:max-h-[min(84dvh,calc(100dvh-var(--desktop-titlebar-height,0px)-24px))] md:w-[min(38rem,calc(100vw-32px))] md:-translate-x-1/2 md:rounded-xl"
        >
          <div className="shrink-0 border-b border-hairline bg-surface">
            <header className="flex items-center gap-2 px-5 pt-3 pb-1">
              <Dialog.Title
                id="prefs-title"
                tabIndex={-1}
                className="mr-auto font-display text-[1rem] font-semibold text-ink-primary outline-none"
              >
                Preferences
              </Dialog.Title>
              <Dialog.Close
                aria-label="Close preferences"
                className="pressable inline-flex size-[min(2rem,40px)] items-center justify-center rounded-md text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:size-[44px]"
              >
                <X size={15} aria-hidden />
              </Dialog.Close>
            </header>
            <nav
              ref={navRef}
              aria-label="Preferences sections"
              className="flex flex-nowrap gap-3 overflow-x-auto px-3.5"
            >
              {visibleNav.map((item) => {
                const current = activeSection === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    data-prefs-nav={item.id}
                    aria-current={current ? "true" : undefined}
                    className={`pressable relative shrink-0 rounded-sm px-1.5 py-2 text-[0.8125rem] whitespace-nowrap transition-colors focus-visible:-outline-offset-2 touch:min-h-[44px] ${
                      current
                        ? "font-semibold text-ink-primary after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-ink-primary"
                        : "font-medium text-ink-muted hover:text-ink-primary"
                    }`}
                    onClick={() => jumpTo(item.id)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </div>
          <ConfigHealthStrip view={view} onReview={reviewConfigHealth} />
          <ScrollBox
            fadeBg="surface"
            className="min-h-0 flex-1"
            viewportRef={attachViewport}
            viewportTabIndex={-1}
            contentClassName="pb-12"
            viewportRender={<div onScroll={syncActiveOnScroll} />}
          >
            <ConfigHealthCard
              view={view}
              backupPath={backupPath}
              onResetComplete={(damagedCopy) =>
                setBackupPath(damagedCopy ?? "the Skill Atlas data folder")
              }
              onDismissBackup={() => setBackupPath(null)}
            />
            <Section id="chat" title="In-app Chat" subtitle="Agent CLI used inside Skill Atlas.">
              <ChatAgent view={view} />
            </Section>
            <Section
              id="looks"
              title="Skill folders"
              subtitle="Scanned automatically, plus folders you add."
            >
              <Looks index={index} view={view} initiallyLookedOpen={section === "looked"} />
            </Section>
            <Section
              id="workspaces"
              title="Projects"
              subtitle="Layer a project's skills and rules onto the map."
            >
              <Workspaces index={index} view={view} />
            </Section>
            {desktop ? (
              <Section id="desktop" title="Desktop & tray" subtitle="Close and login behavior.">
                <DesktopSettings />
              </Section>
            ) : null}
            <Section
              id="checks"
              title="Optional checks"
              subtitle="Optional audit hints; errors stay on."
            >
              <Checks index={index} view={view} initiallyOpen={section === "checks"} />
            </Section>
            <Section
              id="agent"
              title="CLI & external agents"
              subtitle="Optional. Let your terminal or an external agent inspect or tune Skill Atlas."
            >
              <ConnectAgents view={view} />
            </Section>
          </ScrollBox>
          <UndoBar
            onAfterUndo={() => {
              document.getElementById(`prefs-${activeSection}`)?.focus({ preventScroll: true });
            }}
          />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
