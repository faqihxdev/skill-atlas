import { Check, ChevronRight, FolderOpen, FolderPlus, Plug, Sparkles } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import {
  addSkillFolder,
  addWorkspace,
  probePath,
  useBackendsQuery,
  useConfigQuery,
  type Probe,
} from "../../shared/api/config.ts";
import { switchWorkspace } from "../../shared/api/queries.ts";
import { useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { CopyButton } from "../../shared/ui/CopyButton.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { SeverityMark } from "../../shared/ui/Marks.tsx";
import { PathField } from "../../shared/ui/PathField.tsx";
import { PathText } from "../../shared/ui/PathText.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { WhereWeLooked } from "../../shared/ui/WhereWeLooked.tsx";
import { setupPrompt } from "../../shared/utils/agents.ts";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { CHAT_SETUP_PROMPT } from "../../shared/utils/chatPrompt.ts";
import { desktop } from "../../shared/utils/desktop.ts";
import { focusFirstSoon } from "../../shared/utils/focus.ts";
import { plural } from "../../shared/utils/format.ts";

type PickedState =
  | { kind: "idle" }
  | { kind: "checking"; path: string }
  | { kind: "found"; path: string; probe: Probe }
  | { kind: "refused"; path: string; error: string };

function describePicked(probe: Probe): string {
  const parts: string[] = [];
  if (probe.skills > 0) parts.push(plural(probe.skills, "skill"));
  if (probe.docs > 0) parts.push(plural(probe.docs, "instruction file"));
  if (probe.mcp > 0) parts.push(plural(probe.mcp, "MCP server"));
  for (const marker of probe.markers) if (!parts.includes(marker)) parts.push(marker);
  return parts.length > 0 ? parts.join(", ") : "Nothing an agent reads was found here";
}

function pickedActionHint(probe: Probe): string | null {
  if (probe.kind === "skills-folder") return "Adds a skill folder";
  if (probe.kind === "project") return "Adds a project workspace";
  return null;
}

/**
 * The welcome card an empty machine gets, centred on the empty map: choose or type a folder,
 * ask a detected agent (always opening as a draft), connect external agents, or see where
 * Skill Atlas looked. It never steals focus on its own.
 */
export function SetupCard({ index }: { index: AtlasIndex }) {
  const [adding, setAdding] = useState(false);
  const [looking, setLooking] = useState(false);
  const [picked, setPicked] = useState<PickedState>({ kind: "idle" });
  const [pickedSaving, setPickedSaving] = useState(false);
  const [pickedError, setPickedError] = useState<string | null>(null);
  const probeSeq = useRef(0);
  const backends = useBackendsQuery();
  const config = useConfigQuery();
  const agentLabel = useChatAgent((state) => state.label);
  const openPreferences = useUi((state) => state.openPreferences);
  // Finding the CLIs takes a few seconds; until then the agent is offered, and Chat explains if
  // none turns up, so the card does not swap buttons under the pointer.
  const hasAgent = backends.data?.backends.some((item) => item.supported) ?? true;
  const focusField = useCallback((element: HTMLInputElement | null) => {
    element?.focus({ preventScroll: true });
  }, []);

  const probeChosen = async (folder: string) => {
    probeSeq.current += 1;
    const seq = probeSeq.current;
    setPickedError(null);
    setPicked({ kind: "checking", path: folder });
    const result = await probePath(folder);
    if (seq !== probeSeq.current) return;
    setPicked(
      result.ok
        ? { kind: "found", path: folder, probe: result.probe }
        : { kind: "refused", path: folder, error: result.error },
    );
  };

  const chooseDesktopFolder = () => {
    void desktop?.pickFolder().then((folder) => {
      if (folder !== null) void probeChosen(folder);
    });
  };

  const addFolder = async (folder: string, probe: Probe) => {
    const refusal =
      probe.kind === "project"
        ? await addWorkspace(folder, (id) => switchWorkspace(id))
        : await addSkillFolder(folder);
    if (!refusal) focusFirstSoon(["[data-card-main]"]);
    return refusal;
  };

  const pickedUsable = picked.kind === "found" ? pickedActionHint(picked.probe) : null;
  const pickedSuggestion =
    picked.kind === "found" && pickedUsable === null ? picked.probe.suggestion : null;
  const configError = index.atlas.configError;
  const newerConfig = configError?.status === "unsupported";

  return (
    <div className="pointer-events-none absolute inset-0 z-[5] flex">
      <ScrollBox
        className="min-h-0 flex-1"
        contentClassName="flex min-h-full items-center justify-center px-4 py-14 max-md:items-start max-md:pt-[76px]"
        viewportTabIndex={-1}
      >
        <section
          aria-labelledby="setup-card-title"
          data-setup-card
          className="fade-up pointer-events-auto h-fit w-full max-w-[26rem] rounded-lg border border-hairline bg-surface p-5 shadow-popover"
        >
          <h2
            id="setup-card-title"
            className="font-display text-[1.125rem] font-semibold text-ink-primary"
          >
            Welcome to Skill Atlas
          </h2>
          <p className="mt-1 text-[0.875rem] leading-relaxed text-ink-secondary">
            Maps your skills, instructions and MCP servers. Read-only.
          </p>
          <p className="mt-1 text-[0.8125rem] leading-snug text-ink-muted">
            Nothing found in the default folders yet.
          </p>

          {configError ? (
            <div
              role="alert"
              data-setup-config-error
              className="mt-3 flex items-center justify-between gap-2 rounded-md border border-edge bg-canvas px-3 py-2 text-[0.8125rem]"
            >
              <span className="flex min-w-0 flex-1 items-start gap-2">
                <SeverityMark
                  severity={newerConfig ? "warning" : "error"}
                  onCap="text-[0.8125rem] leading-snug"
                />
                <span className="min-w-0 leading-snug text-ink-primary">
                  {newerConfig
                    ? configError.usingDefaults
                      ? "config.json is from a newer Skill Atlas. Using defaults."
                      : "config.json is from a newer Skill Atlas. Using last working copy."
                    : configError.usingDefaults
                      ? "config.json has an error. Using defaults."
                      : "config.json has an error. Using last working copy."}
                </span>
              </span>
              <Button data-preferences-opener onClick={() => openPreferences()}>
                Review
              </Button>
            </div>
          ) : null}

          <div className="mt-4 space-y-2.5">
            {desktop ? (
              <div className="space-y-2">
                <Button
                  variant={picked.kind === "found" && pickedUsable ? "secondary" : "primary"}
                  wrap
                  className="w-full"
                  onClick={chooseDesktopFolder}
                >
                  <FolderOpen size={15} aria-hidden className="shrink-0" />
                  Choose a folder or project…
                </Button>
                {picked.kind !== "idle" ? (
                  <div className="space-y-2 rounded-md border border-hairline bg-canvas p-3 text-[0.8125rem]">
                    <PathText path={picked.path} className="block text-ink-primary" />
                    <p
                      role={pickedError || picked.kind === "refused" ? "alert" : "status"}
                      className={`flex items-start gap-1.5 text-[0.78125rem] leading-snug ${
                        pickedError || picked.kind === "refused"
                          ? "text-ink-primary"
                          : pickedUsable
                            ? "text-ink-secondary"
                            : "text-ink-muted"
                      }`}
                    >
                      {pickedUsable && !pickedError ? (
                        <Check
                          size={13}
                          aria-hidden
                          className="mt-[2px] shrink-0 text-ink-primary"
                        />
                      ) : null}
                      <span>
                        {pickedError
                          ? pickedError
                          : picked.kind === "checking"
                            ? "Checking folder…"
                            : picked.kind === "refused"
                              ? picked.error
                              : pickedUsable
                                ? `${describePicked(picked.probe)}. ${pickedUsable}.`
                                : describePicked(picked.probe)}
                      </span>
                    </p>
                    {pickedSuggestion ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-surface px-2.5 py-2 text-[0.78125rem]">
                        <span className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere] text-ink-secondary">
                          {pickedSuggestion.reason}:{" "}
                          <PathText
                            path={pickedSuggestion.path}
                            className="text-[0.75rem] text-ink-primary"
                          />
                        </span>
                        <Button onClick={() => void probeChosen(pickedSuggestion.path)}>
                          Use that folder
                        </Button>
                      </div>
                    ) : null}
                    {picked.kind === "found" && pickedUsable ? (
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="primary"
                          aria-disabled={pickedSaving}
                          onClick={() => {
                            if (pickedSaving) return;
                            setPickedSaving(true);
                            void addFolder(picked.path, picked.probe).then((refusal) => {
                              setPickedSaving(false);
                              if (refusal) setPickedError(refusal.error);
                            });
                          }}
                        >
                          {pickedSaving ? "Adding…" : "Add"}
                        </Button>
                        <Button variant="ghost" onClick={chooseDesktopFolder}>
                          Choose another…
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div>
                  <button
                    type="button"
                    aria-expanded={adding}
                    aria-controls="setup-card-add"
                    className="pressable -ml-1 inline-flex w-fit items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
                    onClick={() => setAdding(!adding)}
                  >
                    <ChevronRight
                      size={13}
                      aria-hidden
                      className={`transition-transform duration-(--dur-mid) ease-out-soft ${adding ? "rotate-90" : ""}`}
                    />
                    Or type a folder path
                  </button>
                  <Fold open={adding} id="setup-card-add">
                    <div className="pt-1.5 pb-1">
                      <PathField
                        id="setup-card-path"
                        label="Folder or project path"
                        placeholder="~/dotfiles/skills or ~/Projects/my-app"
                        action="Add"
                        inputRef={focusField}
                        hint={pickedActionHint}
                        onAdd={addFolder}
                      />
                    </div>
                  </Fold>
                </div>
              </div>
            ) : (
              <div>
                <Button
                  variant="primary"
                  wrap
                  className="w-full"
                  aria-expanded={adding}
                  aria-controls="setup-card-add"
                  onClick={() => setAdding(!adding)}
                >
                  <FolderPlus size={15} aria-hidden className="shrink-0" />
                  Add a folder or project…
                </Button>
                <Fold open={adding} id="setup-card-add">
                  <div className="pt-2 pb-1">
                    <PathField
                      id="setup-card-path"
                      label="Folder or project path"
                      placeholder="~/dotfiles/skills or ~/Projects/my-app"
                      action="Add"
                      inputRef={focusField}
                      hint={pickedActionHint}
                      onAdd={addFolder}
                    />
                  </div>
                </Fold>
              </div>
            )}

            {hasAgent ? (
              <div className="space-y-1">
                <Button
                  wrap
                  className="w-full"
                  onClick={() => useChatStore.getState().openComposer(CHAT_SETUP_PROMPT)}
                >
                  <Sparkles size={15} aria-hidden className="shrink-0" />
                  {agentLabel ? `Ask ${agentLabel} to set this up` : "Ask an agent to set this up"}
                </Button>
                <p className="text-[0.75rem] leading-snug text-ink-muted">
                  Opens Chat with a draft prompt. Read-only until you approve.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                <CopyButton
                  wrap
                  className="w-full"
                  getText={() => setupPrompt(config.data?.file ?? null)}
                  icon={<Sparkles size={15} aria-hidden className="shrink-0" />}
                >
                  Copy setup prompt for your agent
                </CopyButton>
                <p className="text-[0.78125rem] leading-snug text-ink-muted">
                  Paste into Claude Code, Codex or Cursor.
                </p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2">
              <button
                type="button"
                aria-expanded={looking}
                aria-controls="setup-card-looked"
                className="pressable -ml-1 inline-flex w-fit items-center gap-1 rounded-md px-1 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
                onClick={() => setLooking(!looking)}
              >
                <ChevronRight
                  size={13}
                  aria-hidden
                  className={`transition-transform duration-(--dur-mid) ease-out-soft ${looking ? "rotate-90" : ""}`}
                />
                See where Skill Atlas looked
              </button>
              <button
                type="button"
                data-preferences-opener
                className="pressable inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[0.8125rem] text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
                onClick={() => openPreferences("agent")}
              >
                <Plug size={13} aria-hidden />
                {desktop ? "Connect agents & CLI…" : "Agent setup…"}
              </button>
            </div>
            <Fold open={looking} id="setup-card-looked">
              <div className="pt-1">
                <WhereWeLooked />
              </div>
            </Fold>
          </div>
        </section>
      </ScrollBox>
    </div>
  );
}
