import { MessageSquareText, X } from "lucide-react";
import { useRescanMutation } from "../../shared/api/queries.ts";
import { useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi, type FindingFilter } from "../../shared/state/ui.ts";
import { Button, IconButton } from "../../shared/ui/Button.tsx";
import { CopyButton } from "../../shared/ui/CopyButton.tsx";
import { FindingList } from "../../shared/ui/FindingRow.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { SeverityMark } from "../../shared/ui/Marks.tsx";
import { PathText } from "../../shared/ui/PathText.tsx";
import { countBySeverity, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { CHAT_SETUP_PROMPT, findingsPrompt } from "../../shared/utils/chatPrompt.ts";
import { firstSkillsFolder, plural, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import { looseWhenTall } from "../../shared/utils/sticky.ts";

function shortenHome(raw: string, home: string): string {
  const normRaw = raw.replaceAll("\\", "/");
  const normHome = home.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normRaw.toLowerCase().startsWith(`${normHome.toLowerCase()}/`)) {
    return `~/${normRaw.slice(normHome.length + 1)}`;
  }
  return raw;
}

/** Shown when the scan found providers/files but no skills yet. */
function NoSkills({ index }: { index: AtlasIndex }) {
  const rescan = useRescanMutation();
  const openPreferences = useUi((state) => state.openPreferences);
  const agent = useChatAgent((state) => state.label);
  const providers = index.atlas.nodes
    .filter((node) => node.kind === "provider")
    .map((node) => PROVIDER_LABEL[node.provider]);
  const lookedIn = shortenHome(firstSkillsFolder(index.atlas), index.atlas.home);
  return (
    <div role="status" className="space-y-2">
      <p className="text-[0.875rem] leading-relaxed text-ink-secondary">
        Skill Atlas maps what your AI agents know and can use.{" "}
        {providers.length > 0 ? `${providers.join(", ")} mapped, with no ` : "No "}
        skills found in <PathText path={lookedIn} /> yet.
      </p>
      {/* Desktop map banner already carries Add folder / Ask agent / Where we looked; show actions here only on phones. */}
      <div className="flex flex-wrap gap-2 md:hidden">
        <Button data-preferences-opener onClick={() => openPreferences("looks")}>
          Add folder…
        </Button>
        <Button onClick={() => useChatStore.getState().openComposer(CHAT_SETUP_PROMPT)}>
          {agent ? `Ask ${agent} to set this up` : "Ask an agent to set this up"}
        </Button>
        <Button
          variant="ghost"
          aria-disabled={rescan.isPending}
          onClick={() => {
            if (!rescan.isPending) rescan.mutate();
          }}
        >
          {rescan.isPending ? "Scanning…" : "Scan again"}
        </Button>
      </div>
    </div>
  );
}

/** Calm, dismissible first-visit orientation strip for a populated setup. */
function FirstVisitHint({ index }: { index: AtlasIndex }) {
  const dismiss = useUi((state) => state.dismissOrientation);
  const openPreferences = useUi((state) => state.openPreferences);
  const skills = index.atlas.nodes.filter((node) => node.kind === "skill").length;
  const docs = index.atlas.nodes.filter(
    (node) => node.kind === "doc" && node.role !== "note",
  ).length;
  const notes = index.atlas.nodes.filter(
    (node) => node.kind === "doc" && node.role === "note",
  ).length;
  const mcps = index.atlas.nodes.filter((node) => node.kind === "mcp").length;
  const providers = index.atlas.nodes
    .filter((node) => node.kind === "provider")
    .map((node) => PROVIDER_LABEL[node.provider]);
  const counts: string[] = [];
  if (skills > 0) counts.push(plural(skills, "skill"));
  if (docs > 0) counts.push(plural(docs, "instruction file"));
  if (notes > 0) counts.push(plural(notes, "note"));
  if (mcps > 0) counts.push(plural(mcps, "MCP server"));
  const summary =
    counts.length > 0
      ? `Mapped ${counts.join(", ")}${providers.length > 0 ? ` for ${providers.join(", ")}` : ""}.`
      : "Your agent setup is mapped on the right.";
  return (
    <div
      data-orientation-hint
      className="rounded-lg border border-hairline bg-surface px-3 py-2.5 text-[0.8125rem] leading-snug text-ink-secondary"
    >
      <div className="flex items-start gap-2">
        <p className="min-w-0 flex-1">
          <span className="font-medium text-ink-primary">{summary}</span> Click any card on the map
          to read it and see its connections.
        </p>
        <IconButton label="Dismiss this tip" size="sm" onClick={dismiss}>
          <X size={13} aria-hidden />
        </IconButton>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          wrap
          className="px-2"
          data-preferences-opener
          onClick={() => openPreferences("agent")}
        >
          Connect agents & folders…
        </Button>
      </div>
    </div>
  );
}

function ConfigProblemNotice({ index }: { index: AtlasIndex }) {
  const openPreferences = useUi((state) => state.openPreferences);
  const error = index.atlas.configError;
  if (!error) return null;
  const newer = error.status === "unsupported";
  return (
    <div
      role="alert"
      data-summary-config-error
      className="flex items-center justify-between gap-2.5 rounded-lg border border-edge bg-surface px-3 py-2 text-[0.8125rem]"
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        <SeverityMark
          severity={newer ? "warning" : "error"}
          onCap="text-[0.8125rem] leading-snug"
        />
        <span className="min-w-0 leading-snug text-ink-primary">
          {newer
            ? error.usingDefaults
              ? "config.json was made by a newer Skill Atlas. Using defaults."
              : "config.json was made by a newer Skill Atlas. Using the last working copy."
            : error.usingDefaults
              ? "config.json has an error. Using defaults."
              : "config.json has an error. Using the last working copy."}
        </span>
      </span>
      <Button data-preferences-opener onClick={() => openPreferences()}>
        Review
      </Button>
    </div>
  );
}

function DamagedData({ folder }: { folder: string }) {
  return (
    <div role="alert" className="flex gap-2.5 rounded-lg border border-edge bg-surface px-3 py-2.5">
      <SeverityMark severity="error" onCap="text-[0.875rem] leading-snug" />
      <div className="min-w-0">
        <h3 className="text-[0.875rem] leading-snug font-medium text-ink-primary">
          Your saved dismissals could not be read
        </h3>
        <p className="mt-0.5 text-[0.84375rem] leading-snug text-ink-secondary">
          Dismissed findings start empty. The old file was not deleted: it is in{" "}
          <PathText path={folder} />. This message goes away when the server restarts.
        </p>
      </div>
    </div>
  );
}

export function OverviewPanel({ index }: { index: AtlasIndex }) {
  const filter = useUi((state) => state.findingFilter);
  const setFilter = useUi((state) => state.setFindingFilter);
  const showDismissed = useUi((state) => state.showDismissed);
  const setShowDismissed = useUi((state) => state.setShowDismissed);
  const orientationDismissed = useUi((state) => state.orientationDismissed);

  const open = index.atlas.findings.filter((finding) => !finding.dismissed);
  const dismissed = index.atlas.findings.filter((finding) => finding.dismissed);
  const counts = countBySeverity(open);
  const levels = (
    [
      { id: "error", label: "Errors", count: counts.error },
      { id: "warning", label: "Warnings", count: counts.warning },
      { id: "info", label: "Notes", count: counts.info },
    ] as const
  ).filter((item) => item.count > 0);
  const showFilters = levels.length >= 2;
  const filters: { id: FindingFilter; label: string; count: number }[] = showFilters
    ? [{ id: "all", label: "All", count: open.length }, ...levels]
    : [];
  const activeFilter = showFilters && filter !== "all" && counts[filter] > 0 ? filter : "all";
  const shown = open.filter(
    (finding) => activeFilter === "all" || finding.severity === activeFilter,
  );
  const emptyMap = index.atlas.nodes.length === 0;
  const noSkills = !emptyMap && !index.atlas.nodes.some((node) => node.kind === "skill");
  const showOrientation = !emptyMap && !noSkills && !orientationDismissed;
  const hasConfigError = Boolean(index.atlas.configError);
  const hasNotice =
    index.atlas.damagedCopy !== null || hasConfigError || noSkills || showOrientation;

  const emptyMessage = emptyMap
    ? "Nothing checked yet. Findings appear here once Skill Atlas maps a folder."
    : noSkills
      ? "No skills to check yet."
      : dismissed.length > 0
        ? `No open findings. ${plural(dismissed.length, "finding")} you dismissed ${dismissed.length === 1 ? "is" : "are"} hidden below.`
        : "No open findings. Every check passes.";

  return (
    <div
      className="@container"
      ref={(element) => {
        const aside = element?.closest("aside");
        if (aside) aside.scrollTop = useUi.getState().summaryScroll;
      }}
    >
      <h2 id="summary-title" tabIndex={-1} className="sr-only">
        Audit summary
      </h2>
      {hasNotice ? (
        <div className="flex shrink-0 flex-col gap-3 border-b border-hairline px-5 py-4">
          {index.atlas.damagedCopy ? <DamagedData folder={index.atlas.damagedCopy} /> : null}
          {hasConfigError ? <ConfigProblemNotice index={index} /> : null}
          {noSkills ? <NoSkills index={index} /> : null}
          {showOrientation ? <FirstVisitHint index={index} /> : null}
        </div>
      ) : null}

      <section aria-labelledby="findings-title">
        <div
          data-sticky
          ref={looseWhenTall}
          className="sticky top-0 z-[15] bg-canvas data-[loose]:static"
        >
          <div
            className={`flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 pt-[5px] pr-3 pl-5 max-md:contents ${showFilters ? "" : "pb-2"}`}
          >
            <h2
              id="findings-title"
              tabIndex={-1}
              className="mr-auto font-display text-[0.875rem] font-semibold text-ink-primary max-md:sr-only"
            >
              Findings
              {!showFilters && open.length > 0 ? (
                <span className="ml-2 font-sans font-normal text-ink-muted tabular-nums">
                  {open.length}
                </span>
              ) : null}
            </h2>
            {shown.length > 0 ? (
              <span className="max-md:hidden">
                <CopyButton
                  variant="ghost"
                  className="-ml-2 px-2"
                  getText={() => findingsPrompt(index, shown)}
                  icon={<MessageSquareText size={15} aria-hidden />}
                >
                  Copy for chat
                </CopyButton>
              </span>
            ) : null}
          </div>
          {showFilters ? (
            <div
              className="flex shrink-0 flex-wrap gap-1 px-4 pt-2 pb-2"
              role="group"
              aria-label="Show findings of"
            >
              {filters.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={activeFilter === item.id}
                  className="pressable min-h-[min(2rem,40px)] rounded-md border border-transparent px-2.5 py-1 text-[0.8125rem] text-ink-muted hover:text-ink-primary touch:min-h-[44px] aria-pressed:border-control-edge aria-pressed:bg-surface-elevated aria-pressed:font-medium aria-pressed:text-ink-primary"
                  onClick={() => setFilter(item.id)}
                >
                  {item.label} <span className="tabular-nums">{item.count}</span>
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="px-2.5 pb-6">
          {shown.length === 0 ? (
            <p className="px-2.5 py-3 text-[0.875rem] text-ink-muted" role="status">
              {emptyMessage}
            </p>
          ) : (
            <FindingList className="fade-up" index={index} findings={shown} showNode scope="open" />
          )}
          {dismissed.length > 0 ? (
            <>
              <button
                type="button"
                data-dismissed-toggle
                aria-expanded={showDismissed}
                aria-controls="summary-dismissed"
                className="pressable mt-2 min-h-8 rounded px-2.5 py-1.5 text-[0.8125rem] text-ink-muted hover:text-ink-primary touch:min-h-[44px]"
                onClick={() => setShowDismissed(!showDismissed)}
              >
                {showDismissed ? "Hide" : "Show"} {plural(dismissed.length, "dismissed finding")}
              </button>
              <Fold open={showDismissed} id="summary-dismissed">
                <FindingList
                  label="Dismissed findings"
                  index={index}
                  findings={dismissed}
                  showNode
                  scope="dismissed"
                  folded={!showDismissed}
                />
              </Fold>
            </>
          ) : null}
        </div>
      </section>
    </div>
  );
}
