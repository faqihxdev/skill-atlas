import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, ChevronRight, ExternalLink, RefreshCw, Settings2 } from "lucide-react";
import { useRef, useState } from "react";
import type { AgentBackendId, ChatBackendInfo } from "../../../shared/atlas.ts";
import {
  refreshBackends,
  saveCliPath,
  useBackendsQuery,
  useConfigQuery,
  useModelsQuery,
} from "../../shared/api/config.ts";
import { AGENT_SHORT_NAME, useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { CopyButton, CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { notify } from "../../shared/ui/Toasts.tsx";
import { AGENT_INSTALLS, resolveAgentModel, setupPrompt } from "../../shared/utils/agents.ts";
import { POPOVER_COLLISION_PADDING } from "../../shared/utils/desktop.ts";

export interface AgentInfo {
  /** Null until the server has said which CLIs it found. */
  installed: ChatBackendInfo[] | null;
  active: ChatBackendInfo | null;
  model: string | null;
}

/** Which agent CLIs are installed and which one answers. Asked for when Chat first opens. */
export function useAgentInfo(): AgentInfo {
  const backends = useBackendsQuery();
  const chosen = useChatAgent((state) => state.backend);
  const chosenModel = useChatAgent((state) => state.model);
  if (!backends.data) return { installed: null, active: null, model: null };
  const installed = backends.data.backends.filter((item) => item.supported);
  const activeId = chosen ?? backends.data.active.backend;
  const active = installed.find((item) => item.id === activeId) ?? null;
  return {
    installed,
    active,
    model: chosen ? chosenModel : backends.data.active.model,
  };
}

const MENU_ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-[0.84375rem] text-ink outline-none touch:min-h-[44px] data-[highlighted]:bg-surface-elevated data-[highlighted]:text-ink-primary";
const GROUP_LABEL = "px-2.5 pt-1.5 pb-0.5 text-[0.71875rem] font-medium text-ink-muted";

/**
 * The agent and model Chat answers with. It shows only when there is a choice to make. A switch
 * mid-conversation keeps the transcript, and the next agent reads it with the next question.
 */
export function AgentPicker({
  info,
  busy,
  side = "top",
  compact = false,
}: {
  info: AgentInfo;
  busy: boolean;
  side?: "top" | "bottom";
  /** Short header mode: show the agent's short name and keep the model inside the menu. */
  compact?: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const models = useModelsQuery(info.active?.id ?? null);
  const switchAgent = useChatStore((state) => state.switchAgent);
  const hasMessages = useChatStore((state) => state.messages.length > 0);
  const installed = info.installed ?? [];
  const modelList = models.data?.models ?? [];
  if (!info.active || (installed.length < 2 && modelList.length < 2)) return null;
  const active = info.active;
  const resolved = resolveAgentModel(
    active.id,
    modelList,
    info.model,
    models.data?.default ?? null,
  );
  const fullLabel = `${AGENT_SHORT_NAME[active.id]}${resolved.label ? ` · ${resolved.label}` : ""}`;
  const triggerLabel = compact ? AGENT_SHORT_NAME[active.id] : fullLabel;

  const pick = (backend: AgentBackendId, nextModel: string | null) => {
    if (backend === active.id && (nextModel ?? "") === resolved.selectedId) return;
    switchAgent(backend, nextModel);
    if (hasMessages && backend !== active.id) {
      notify(`Next reply from ${AGENT_SHORT_NAME[backend]}, with this chat so far`);
    }
  };

  return (
    <Menu.Root>
      <span ref={anchor} className="inline-flex min-w-0">
        <Menu.Trigger
          data-agent-picker
          aria-label={`Chat agent: ${fullLabel}`}
          title={fullLabel}
          disabled={busy}
          className="pressable inline-flex min-h-[min(1.75rem,36px)] min-w-0 items-center gap-1.5 rounded-md px-1.5 text-[0.8125rem] text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary disabled:opacity-50 aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary touch:min-h-[44px]"
        >
          <ProviderLogo provider={active.id} size={13} className="shrink-0" />
          <span className="truncate">{triggerLabel}</span>
          <ChevronDown size={12} aria-hidden className="shrink-0" />
        </Menu.Trigger>
      </span>
      <Menu.Portal>
        <Menu.Positioner
          anchor={anchor}
          side={side}
          sideOffset={6}
          align="start"
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Menu.Popup
            aria-label="Chat agent and model"
            className="overlay-popup max-h-(--available-height) max-w-(--available-width) min-w-[min(15rem,var(--available-width))] origin-(--transform-origin) overflow-y-auto rounded-lg border border-edge bg-surface p-1 shadow-popover outline-none"
          >
            {installed.length >= 2 ? (
              <Menu.Group>
                <Menu.GroupLabel className={GROUP_LABEL}>Agent</Menu.GroupLabel>
                <Menu.RadioGroup
                  value={active.id}
                  onValueChange={(next) => pick(next as AgentBackendId, null)}
                >
                  {installed.map((item) => (
                    <Menu.RadioItem
                      key={item.id}
                      value={item.id}
                      className={MENU_ITEM}
                      closeOnClick
                    >
                      <ProviderLogo provider={item.id} size={14} className="shrink-0" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{item.label}</span>
                        {item.keepsLocalLogs ? (
                          <span className="block text-[0.71875rem] leading-tight text-ink-muted">
                            Keeps local logs
                          </span>
                        ) : null}
                      </span>
                      <Menu.RadioItemIndicator>
                        <Check size={14} aria-hidden />
                      </Menu.RadioItemIndicator>
                    </Menu.RadioItem>
                  ))}
                </Menu.RadioGroup>
              </Menu.Group>
            ) : null}
            {resolved.options.length >= 2 ? (
              <Menu.Group>
                <Menu.GroupLabel className={GROUP_LABEL}>Model</Menu.GroupLabel>
                <Menu.RadioGroup
                  value={resolved.selectedId}
                  onValueChange={(next) => pick(active.id, next === "" ? null : String(next))}
                >
                  {resolved.options.map((item) => (
                    <Menu.RadioItem
                      key={item.id}
                      value={item.id}
                      title={item.label}
                      className={MENU_ITEM}
                      closeOnClick
                    >
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <Menu.RadioItemIndicator>
                        <Check size={14} aria-hidden />
                      </Menu.RadioItemIndicator>
                    </Menu.RadioItem>
                  ))}
                </Menu.RadioGroup>
              </Menu.Group>
            ) : null}
            <Menu.Separator className="mx-1 my-1 h-px bg-hairline" />
            <Menu.Item
              className={MENU_ITEM}
              data-preferences-opener
              onClick={() => useUi.getState().openPreferences("chat")}
            >
              <Settings2 size={14} aria-hidden className="shrink-0 text-ink-muted" />
              <span className="flex-1">Chat preferences…</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** A quiet line naming who answers, and that the CLI keeps its own copy when it does. */
export function AgentNote({ info, named }: { info: AgentInfo; named: boolean }) {
  const active = info.active;
  if (!active || (!named && !active.keepsLocalLogs)) return null;
  return (
    <p data-agent-note className="text-[0.78125rem] leading-snug text-ink-muted">
      {named ? `Using ${active.label}. ` : ""}
      {active.keepsLocalLogs ? `${AGENT_SHORT_NAME[active.id]} keeps local session logs.` : ""}
    </p>
  );
}

export const NO_AGENT_REASON_ID = "chat-no-agent-reason";

/**
 * Chat with no agent CLI on the PC: what to install, a custom path, and Check again, which finds
 * a CLI installed since without a restart.
 */
export function NoAgent() {
  const config = useConfigQuery();
  const backends = useBackendsQuery();
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [backend, setBackend] = useState<AgentBackendId>("claude");
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const unsupported = (backends.data?.backends ?? []).filter(
    (item) => item.installed && !item.supported,
  );
  const unsupportedIds = new Set(unsupported.map((item) => item.id));
  const otherInstalls = AGENT_INSTALLS.filter((item) => !unsupportedIds.has(item.id));

  return (
    <div data-chat-no-agent className="space-y-3 py-1">
      {unsupported.length > 0 ? (
        <>
          <p id={NO_AGENT_REASON_ID} className="text-[0.875rem] leading-relaxed text-ink-secondary">
            Found{" "}
            {unsupported
              .map((item) => `${item.label}${item.version ? ` ${item.version}` : ""}`)
              .join(", ")}
            , which needs an update to power Chat. Update below, then click Check again:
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
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2 text-[0.8125rem] text-ink-primary">
                    <ProviderLogo provider={item.id} size={14} className="shrink-0" />
                    <span className="min-w-0">
                      <span className="font-medium">{item.label}</span>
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
        </>
      ) : (
        <p id={NO_AGENT_REASON_ID} className="text-[0.875rem] leading-relaxed text-ink-secondary">
          Chat runs using an AI agent installed on this computer. None was found yet. Install one
          below, then click Check again:
        </p>
      )}
      {otherInstalls.length > 0 ? (
        <ul
          aria-label="Agent CLIs Chat can use"
          className="divide-y divide-hairline rounded-lg border border-hairline bg-canvas"
        >
          {otherInstalls.map((item) => (
            <li key={item.id} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="flex min-w-0 items-center gap-2 text-[0.8125rem] text-ink-primary">
                <ProviderLogo provider={item.id} size={14} className="shrink-0" />
                <span className="truncate">{item.label}</span>
              </span>
              <a
                href={item.url}
                target="_blank"
                rel="noreferrer"
                className="pressable inline-flex min-h-[min(1.75rem,36px)] shrink-0 items-center gap-1 rounded-md px-2 text-[0.78125rem] font-medium text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px]"
              >
                Get {item.label}
                <ExternalLink size={12} aria-hidden />
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="space-y-1">
        <button
          type="button"
          aria-expanded={commandsOpen}
          aria-controls="chat-install-commands"
          className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => setCommandsOpen(!commandsOpen)}
        >
          <ChevronRight
            size={13}
            aria-hidden
            className={`transition-transform duration-(--dur-mid) ease-out-soft ${commandsOpen ? "rotate-90" : ""}`}
          />
          Install from a terminal
        </button>
        <Fold open={commandsOpen} id="chat-install-commands">
          <ul
            aria-label="Terminal install commands"
            className="divide-y divide-hairline rounded-lg border border-hairline bg-canvas"
          >
            {AGENT_INSTALLS.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 py-1 pr-1 pl-3"
              >
                <span className="w-24 shrink-0 text-[0.8125rem] text-ink-primary">
                  {item.label}
                </span>
                <code className="min-w-0 flex-1 basis-44 font-mono text-[0.75rem] [overflow-wrap:anywhere] text-ink-secondary">
                  {item.command}
                </code>
                <CopyIconButton
                  label={`Copy the ${item.label} install command`}
                  getText={() => item.command}
                />
              </li>
            ))}
          </ul>
        </Fold>
        <button
          type="button"
          aria-expanded={customOpen}
          aria-controls="chat-cli-path"
          className="pressable -ml-1 inline-flex items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => setCustomOpen(!customOpen)}
        >
          <ChevronRight
            size={13}
            aria-hidden
            className={`transition-transform duration-(--dur-mid) ease-out-soft ${customOpen ? "rotate-90" : ""}`}
          />
          Use a CLI at a custom path
        </button>
        <Fold open={customOpen} id="chat-cli-path">
          <form
            className="space-y-1.5 pb-1"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = path.trim();
              if (trimmed === "") {
                setError("Type the full path of the program.");
                return;
              }
              void saveCliPath(backend, trimmed).then((refusal) => {
                setError(refusal ? refusal.error : null);
                if (!refusal) setPath("");
              });
            }}
          >
            <div className="flex flex-wrap gap-1.5">
              <select
                aria-label="Agent"
                value={backend}
                className="min-h-[min(2rem,40px)] rounded-md border border-control-edge bg-canvas px-2 text-[0.8125rem] text-ink-primary outline-none focus:border-ink-primary touch:min-h-[44px]"
                onChange={(event) => setBackend(event.target.value as AgentBackendId)}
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
                value={path}
                placeholder="Full path to the program"
                className="min-h-[min(2rem,40px)] min-w-0 flex-1 basis-40 rounded-md border border-control-edge bg-canvas px-2.5 font-mono text-[0.8125rem] text-ink-primary outline-none placeholder:font-sans placeholder:text-ink-muted focus:border-ink-primary touch:min-h-[44px]"
                onChange={(event) => setPath(event.target.value)}
              />
              <Button type="submit">Save</Button>
            </div>
            {error ? (
              <p role="alert" className="text-[0.78125rem] text-ink-primary">
                {error}
              </p>
            ) : null}
          </form>
        </Fold>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          data-chat-check-again
          aria-disabled={checking}
          onClick={() => {
            if (checking) return;
            setChecking(true);
            void refreshBackends().finally(() => setChecking(false));
          }}
        >
          <RefreshCw size={14} aria-hidden />
          {checking ? "Checking…" : "Check again"}
        </Button>
        <CopyButton wrap variant="ghost" getText={() => setupPrompt(config.data?.file ?? null)}>
          Copy setup prompt for your agent
        </CopyButton>
      </div>
    </div>
  );
}
