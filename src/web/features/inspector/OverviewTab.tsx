import { Check, ChevronRight, Eye } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import type {
  AtlasNode,
  ProviderId,
  ProviderNode,
  SkillNode,
  Visibility,
} from "../../../shared/atlas.ts";
import { useUi } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { NodeIcon, SeverityMark } from "../../shared/ui/Marks.tsx";
import { PathText } from "../../shared/ui/PathText.tsx";
import { ProviderLogo } from "../../shared/ui/ProviderLogos.tsx";
import { Rich } from "../../shared/ui/Rich.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { focusInspector, moveByArrowKeys } from "../../shared/utils/focus.ts";
import { previewHandlers } from "../../shared/utils/mapPreview.ts";
import type { AtlasIndex, Link } from "../../shared/utils/atlasIndex.ts";
import { groupSkills, type SkillLane } from "../../shared/utils/skillGroups.ts";
import {
  formatBytes,
  formatDate,
  formatNumber,
  formatRelative,
  groupPath,
  kindLabel,
  loadingLabel,
  plural,
  PROVIDER_LABEL,
  shortPath,
  VISIBILITY_LABEL,
} from "../../shared/utils/format.ts";

function DetailsMeta({ node }: { node: AtlasNode }) {
  const chips: string[] = [];
  if (node.kind === "skill") {
    chips.push(loadingLabel(node));
    if (node.registry?.customized === true) chips.push("Customized");
    if (node.registry?.customized === false) chips.push("Upstream");
    if (node.macSynced) chips.push("Synced to the Mac");
    if (node.linkTarget) chips.push("Linked folder");
  }
  if (node.kind === "mcp" && node.transport) {
    chips.push(node.transport === "http" ? "Hosted over HTTP" : "Runs locally");
  }
  return (
    <div className="mb-4 flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-[0.8125rem] text-ink-muted">{kindLabel(node)}</span>
      {chips.map((chip) => (
        <span
          key={chip}
          className="rounded-md bg-surface-elevated px-2 py-0.5 text-[0.78125rem] text-ink-secondary"
        >
          {chip}
        </span>
      ))}
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count?: number;
  children: ReactNode;
}) {
  return (
    <section className="mt-6 first:mt-0">
      <h3 className="mb-2 font-display text-[0.875rem] font-semibold text-ink-primary">
        {title}
        {count === undefined || count === 0 ? null : (
          <span className="ml-2 font-normal text-ink-muted">{count}</span>
        )}
      </h3>
      {children}
    </section>
  );
}

function Facts({ rows }: { rows: [string, ReactNode, ReactNode?][] }) {
  return (
    <dl className="grid grid-cols-1 gap-y-2.5 text-[0.875rem] @min-[20rem]:grid-cols-[7.5rem_minmax(0,1fr)] @min-[20rem]:gap-x-4 @min-[20rem]:gap-y-1.5">
      {rows.map(([key, value, term]) => (
        <div key={key} className="flex min-w-0 flex-col gap-0.5 @min-[20rem]:contents">
          <dt className="min-w-0 [overflow-wrap:anywhere] text-ink-muted">{term ?? key}</dt>
          <dd className="min-w-0 break-words text-ink">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Mono({ children }: { children: ReactNode }) {
  return <span className="font-mono text-[0.78125rem] [overflow-wrap:anywhere]">{children}</span>;
}

/** A long frontmatter value: its start, with the whole value folded beneath. */
function LongValue({ value }: { value: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        className="pressable text-left text-ink-secondary hover:text-ink-primary touch:min-h-[44px]"
        onClick={() => setOpen(!open)}
      >
        <Mono>{value.slice(0, 80)}…</Mono>
        <span className="ml-2 text-[0.8125rem] text-ink-muted">{open ? "Hide" : "Show all"}</span>
      </button>
      <Fold open={open} id={id}>
        <ScrollBox
          fadeBg="surface"
          className="mt-1.5 max-h-64 overflow-hidden rounded-md bg-surface"
          viewportClassName="p-2 font-mono text-[0.75rem] whitespace-pre-wrap"
          viewportRender={<pre />}
        >
          {value}
        </ScrollBox>
      </Fold>
    </div>
  );
}

function PathValue({ abs, home, label }: { abs: string; home: string; label: string }) {
  return (
    <span className="inline-flex max-w-full min-w-0 items-start gap-1">
      <span className="min-w-0">
        <PathText path={shortPath(abs, home)} className="text-[0.78125rem]" />
      </span>
      <span className="-mt-1 shrink-0">
        <CopyIconButton getText={() => abs} label={label} />
      </span>
    </span>
  );
}

/** One connected node, with the lines that make the connection behind a disclosure. */
function LinkRow({
  index,
  currentNode,
  link,
  evidenceNodeId,
}: {
  index: AtlasIndex;
  currentNode: AtlasNode;
  link: Link;
  /** The node whose files hold the evidence lines. */
  evidenceNodeId: string;
}) {
  const [open, setOpen] = useState(false);
  const evidenceId = useId();
  const followLink = useUi((state) => state.followLink);
  const other = index.nodes.get(link.nodeId);
  if (!other) return null;
  const evidence = link.evidence;

  const jumpTo = (targetNodeId: string, path: string | null, line: number | null) => {
    const aside = document.querySelector<HTMLElement>("aside");
    const ui = useUi.getState();
    ui.clearMapPreview("inspector");
    followLink(
      {
        nodeId: currentNode.id,
        path: ui.openFile?.path ?? null,
        line: ui.openFile?.line ?? null,
        terms: ui.openFile?.terms ?? [],
        tab: "details",
        scrollTop: aside?.scrollTop ?? 0,
        label: currentNode.name,
      },
      {
        nodeId: targetNodeId,
        path,
        line,
        tab: "read",
        reveal: targetNodeId !== currentNode.id,
      },
    );
    focusInspector();
  };

  return (
    <li>
      <div
        className="group flex items-center gap-1 rounded-lg transition-colors hover:bg-surface"
        {...previewHandlers([other.id], "inspector")}
      >
        {evidence.length > 0 ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={evidenceId}
            aria-label={`${open ? "Hide" : "Show"} the lines that link ${other.name}`}
            className="grid size-[min(2rem,40px)] shrink-0 place-items-center rounded-md text-ink-muted pressable hover:bg-surface-elevated hover:text-ink-primary touch:size-[44px]"
            onClick={() => setOpen(!open)}
          >
            <ChevronRight
              size={14}
              aria-hidden
              className={`transition-transform duration-(--dur-mid) ease-out-soft ${open ? "rotate-90" : ""}`}
            />
          </button>
        ) : (
          <span className="size-[min(2rem,40px)] shrink-0 touch:w-[44px]" />
        )}
        <button
          type="button"
          className="pressable flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5 pr-2 text-left touch:min-h-[44px]"
          onClick={() => jumpTo(other.id, null, null)}
        >
          <NodeIcon node={other} size={14} className="shrink-0" />
          <span className="min-w-0 truncate text-[0.875rem] font-medium text-ink-primary">
            {other.name}
          </span>
          <span className="min-w-0 max-w-full break-words text-[0.78125rem] text-ink-muted">
            {kindLabel(other).toLowerCase()}
            {link.explicit ? "" : ", by name"}
          </span>
          {evidence.length > 1 ? (
            <span className="ml-auto shrink-0 text-[0.78125rem] text-ink-muted">
              {plural(evidence.length, "place")}
            </span>
          ) : null}
        </button>
      </div>
      {evidence.length > 0 ? (
        <Fold open={open} id={evidenceId}>
          <ul className="mb-1.5 ml-7 border-l border-hairline pl-2">
            {evidence.map((item) => (
              <li key={`${item.file}:${item.line}:${item.text}`}>
                <button
                  type="button"
                  className="pressable block w-full rounded-md px-2 py-1 text-left hover:bg-surface touch:min-h-[44px]"
                  onClick={() => jumpTo(evidenceNodeId, item.file, item.line)}
                >
                  <span className="font-mono text-[0.75rem] text-ink-muted">
                    {item.file}:{item.line}
                  </span>
                  <span className="mt-0.5 line-clamp-2 text-[0.8125rem] leading-snug text-ink-secondary">
                    {item.text}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Fold>
      ) : null}
    </li>
  );
}

function Links({ index, node }: { index: AtlasIndex; node: AtlasNode }) {
  const byName = (a: Link, b: Link) =>
    (index.nodes.get(a.nodeId)?.name ?? "").localeCompare(index.nodes.get(b.nodeId)?.name ?? "");
  // A provider's overview already lists what it loads and registers.
  const shown = (link: Link) =>
    node.kind !== "provider" || link.kinds.some((kind) => kind !== "loads" && kind !== "registers");
  // Being listed in the registry or loaded by a provider is wiring, not a file pointing here,
  // so it is listed apart.
  const wiring = (link: Link) => link.kinds.every((kind) => kind === "lists" || kind === "loads");
  const outgoing = [...(index.outgoing.get(node.id) ?? [])].filter(shown).sort(byName);
  const allIncoming = [...(index.incoming.get(node.id) ?? [])].filter(shown).sort(byName);
  const incoming = allIncoming.filter((link) => !wiring(link));
  const loadedBy = allIncoming.filter(wiring);
  if (outgoing.length === 0 && allIncoming.length === 0) {
    // A provider's wiring is listed above, so an empty section here would read as "no links".
    if (node.kind === "provider") return null;
    return (
      <Section title="Links">
        <p className="text-[0.875rem] text-ink-muted">
          Nothing points here, and it points at nothing.
        </p>
      </Section>
    );
  }
  return (
    <>
      {outgoing.length > 0 ? (
        <Section title="Points to" count={outgoing.length}>
          <ul>
            {outgoing.map((link) => (
              <LinkRow
                key={link.nodeId}
                index={index}
                currentNode={node}
                link={link}
                evidenceNodeId={node.id}
              />
            ))}
          </ul>
        </Section>
      ) : null}
      {incoming.length > 0 ? (
        <Section title="Pointed to from" count={incoming.length}>
          <ul>
            {incoming.map((link) => (
              <LinkRow
                key={link.nodeId}
                index={index}
                currentNode={node}
                link={link}
                evidenceNodeId={link.nodeId}
              />
            ))}
          </ul>
        </Section>
      ) : null}
      {loadedBy.length > 0 ? (
        <Section title="Listed or loaded by" count={loadedBy.length}>
          <ul>
            {loadedBy.map((link) => (
              <LinkRow
                key={link.nodeId}
                index={index}
                currentNode={node}
                link={link}
                evidenceNodeId={link.nodeId}
              />
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  );
}

function SkillOverview({ index, node }: { index: AtlasIndex; node: SkillNode }) {
  const skillFile = node.files.find((file) => file.kind === "skill");
  const extras = Object.entries(node.frontmatter).filter(
    ([key]) => !["name", "description", "disable-model-invocation"].includes(key),
  );
  const skillSize = [
    skillFile?.lines ? plural(skillFile.lines, "line") : null,
    node.skillTokens > 0 ? `about ${formatNumber(node.skillTokens)} tokens when loaded` : null,
  ]
    .filter(Boolean)
    .join(", ");
  const folderSize = [
    node.files.length > 0 ? plural(node.files.length, "file") : null,
    node.bytes > 0 ? formatBytes(node.bytes) : null,
  ]
    .filter(Boolean)
    .join(", ");
  const sizeRows: [string, ReactNode][] = [
    ...(skillSize ? ([["SKILL.md", skillSize]] as [string, ReactNode][]) : []),
    ...(node.description.trim() !== "" && node.descriptionTokens > 0
      ? ([
          ["Description", `about ${formatNumber(node.descriptionTokens)} tokens in every session`],
        ] as [string, ReactNode][])
      : []),
    ...(folderSize ? ([["Folder", folderSize]] as [string, ReactNode][]) : []),
  ];
  return (
    <>
      {node.description ? (
        <p className="text-[0.9375rem] leading-relaxed text-ink">{node.description}</p>
      ) : (
        <p className="text-[0.9375rem] text-ink-muted">No description in the frontmatter.</p>
      )}

      {Object.keys(node.visibility).length > 0 ? (
        <Section title="Who loads it">
          <Facts
            rows={Object.entries(node.visibility).map(([provider, visibility]) => {
              const id = provider as ProviderId;
              return [
                id,
                <span
                  key={id}
                  className={visibility === "missing" ? "text-signal-warning" : undefined}
                >
                  {VISIBILITY_LABEL[visibility]}
                </span>,
                <span key={`${id}-term`} className="inline-flex items-center gap-1.5 text-ink">
                  <ProviderLogo provider={id} size={13} className="shrink-0" />
                  {PROVIDER_LABEL[id]}
                </span>,
              ];
            })}
          />
        </Section>
      ) : null}

      {sizeRows.length > 0 ? (
        <Section title="Size">
          <Facts rows={sizeRows} />
        </Section>
      ) : null}

      <Section title="Record">
        <Facts
          rows={[
            ...(node.registry
              ? ([
                  ...(groupPath(node) !== null
                    ? ([["Group", groupPath(node)]] as [string, ReactNode][])
                    : []),
                  ...(node.registry.label !== node.name
                    ? ([["Registry name", node.registry.label]] as [string, ReactNode][])
                    : []),
                  [
                    "Registry notes",
                    node.registry.notes ? <Rich key="notes" text={node.registry.notes} /> : "None",
                  ],
                ] as [string, ReactNode][])
              : ([["Registry", "Not listed"]] as [string, ReactNode][])),
            ...(node.lastDated
              ? ([["Last dated", formatDate(node.lastDated)]] as [string, ReactNode][])
              : []),
            ["Last edited", formatRelative(node.modifiedAt)],
            ...extras.map(([key, value]): [string, ReactNode] => [
              key,
              value.length > 140 ? (
                <LongValue key={key} value={value} />
              ) : (
                <Mono key={key}>{value}</Mono>
              ),
            ]),
            [
              "Path",
              <PathValue
                key="path"
                abs={node.path}
                home={index.atlas.home}
                label="Copy folder path"
              />,
            ],
            ...(node.linkTarget
              ? ([
                  [
                    "Links to",
                    <PathText
                      key="link"
                      path={shortPath(node.linkTarget, index.atlas.home)}
                      className="text-[0.78125rem]"
                    />,
                  ],
                ] as [string, ReactNode][])
              : []),
          ]}
        />
      </Section>
    </>
  );
}

const VISIBILITY_ORDER: Visibility[] = ["auto", "manual", "hidden", "missing"];
/** Visibility buckets larger than this fold their skill groups by default so Links stay reachable. */
const PROVIDER_FOLD_THRESHOLD = 12;

interface ProviderSkillGroup {
  id: string;
  name: string;
  skills: SkillNode[];
}

function ProviderSkillList({ skills }: { skills: readonly SkillNode[] }) {
  const select = useUi((state) => state.select);
  const listRef = useRef<HTMLUListElement | null>(null);
  return (
    <ul ref={listRef}>
      {skills.map((skill) => (
        <li key={skill.id}>
          <button
            type="button"
            data-provider-skill={skill.id}
            className="pressable flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[0.875rem] text-ink transition-colors hover:bg-surface hover:text-ink-primary focus-visible:bg-surface focus-visible:text-ink-primary touch:min-h-[44px]"
            {...previewHandlers([skill.id], "inspector")}
            onKeyDown={(event) => moveByArrowKeys(event, listRef.current)}
            onClick={() => {
              useUi.getState().clearMapPreview("inspector");
              select(skill.id, { reveal: true });
              focusInspector();
            }}
          >
            <NodeIcon node={skill} size={14} className="shrink-0" />
            <span className="min-w-[45%] flex-1 truncate font-medium text-ink-primary">
              {skill.name}
            </span>
            {skill.group?.subgroup ? (
              <span className="min-w-0 max-w-[42%] shrink truncate text-[0.75rem] text-ink-muted">
                {skill.group.subgroup}
              </span>
            ) : null}
          </button>
        </li>
      ))}
    </ul>
  );
}

function CollapsibleProviderGroup({ group }: { group: ProviderSkillGroup }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  return (
    <li>
      <button
        type="button"
        data-provider-skill-group={group.id}
        aria-expanded={open}
        aria-controls={listId}
        className="group/head pressable flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-surface focus-visible:outline-offset-[-2px] touch:min-h-[44px]"
        {...previewHandlers(
          group.skills.map((skill) => skill.id),
          "inspector",
        )}
        onClick={() => setOpen((was) => !was)}
      >
        <ChevronRight
          size={14}
          aria-hidden
          className={`shrink-0 text-ink-muted transition-transform duration-(--dur-mid) ease-out-soft group-hover/head:text-ink-primary ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1 truncate text-[0.84375rem] font-medium text-ink-primary">
          {group.name}
        </span>
        <span className="shrink-0 text-[0.8125rem] text-ink-muted tabular-nums">
          {group.skills.length}
        </span>
      </button>
      <Fold open={open} id={listId}>
        <div className="mb-1 ml-[15px] border-l border-hairline pl-1.5">
          <ProviderSkillList skills={group.skills} />
        </div>
      </Fold>
    </li>
  );
}

function ProviderSkillBucket({
  visibility,
  matching,
  lane,
}: {
  visibility: Visibility;
  matching: readonly SkillNode[];
  lane: SkillLane;
}) {
  const byId = new Map(matching.map((skill) => [skill.id, skill]));
  const groups: ProviderSkillGroup[] = lane.groups
    .map((group) => ({
      id: group.id,
      name: group.name,
      skills: group.ids
        .map((id) => byId.get(id))
        .filter((skill): skill is SkillNode => skill !== undefined),
    }))
    .filter((group) => group.skills.length > 0);
  const fold = matching.length > PROVIDER_FOLD_THRESHOLD;

  return (
    <Section title={VISIBILITY_LABEL[visibility]} count={matching.length}>
      {fold ? (
        <ul className="-mx-2">
          {groups.map((group) => (
            <CollapsibleProviderGroup
              key={group.id}
              group={lane.framed ? group : { ...group, name: "All skills" }}
            />
          ))}
        </ul>
      ) : lane.framed ? (
        <div className="-mx-2 space-y-2.5">
          {groups.map((group) => (
            <div key={group.id} data-provider-skill-group={group.id}>
              <div className="px-2 pb-0.5 text-[0.75rem] font-medium text-ink-muted">
                {group.name}
              </div>
              <ProviderSkillList skills={group.skills} />
            </div>
          ))}
        </div>
      ) : (
        <div className="-mx-2">
          <ProviderSkillList skills={groups.flatMap((group) => group.skills)} />
        </div>
      )}
    </Section>
  );
}

function ProviderOverview({ index, node }: { index: AtlasIndex; node: ProviderNode }) {
  const lens = useUi((state) => (state.mapFocus?.kind === "lens" ? state.mapFocus.provider : null));
  const setLensFocus = useUi((state) => state.setLensFocus);
  const skills = index.atlas.nodes.filter((other): other is SkillNode => other.kind === "skill");
  const lane = groupSkills(index.atlas.nodes);
  const tracked = skills.some((skill) => skill.visibility[node.provider] !== undefined);
  const active = lens === node.provider;

  const providerErrors = (index.openFindings.get(node.id) ?? []).filter(
    (finding) => finding.severity === "error",
  );
  const hasSkillError = providerErrors.some(
    (finding) =>
      finding.rule.endsWith("-dangling-link") ||
      (finding.rule === "provider-wiring" && finding.title.startsWith("Skills")) ||
      (finding.rule === "unreadable-config" && /\bskills\b/i.test(finding.detail)),
  );
  const missingSkills = skills.filter((skill) => skill.visibility[node.provider] === "missing");

  return (
    <>
      <ul className="space-y-2">
        {node.wiring.map((wiring) => {
          const partialSkillsWarning =
            !wiring.ok && wiring.label === "Skills" && !hasSkillError && missingSkills.length > 0;
          return (
            <li
              key={wiring.label}
              className="flex items-start gap-2.5 text-[0.875rem] leading-snug"
            >
              <span className="flex w-[15px] shrink-0 justify-center">
                {wiring.ok ? (
                  <Check
                    size={15}
                    aria-label="Working"
                    className="mt-[2px] shrink-0 text-ink-muted"
                  />
                ) : partialSkillsWarning ? (
                  <SeverityMark severity="warning" onCap="text-[0.875rem] leading-snug" />
                ) : (
                  <SeverityMark severity="error" onCap="text-[0.875rem] leading-snug" />
                )}
              </span>
              <div className="min-w-0">
                <div className="font-medium text-ink-primary">{wiring.label}</div>
                <div className="break-words text-ink-secondary">{wiring.detail}</div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="mt-4">
        <Button
          variant={active ? "primary" : "secondary"}
          wrap
          aria-pressed={active}
          onClick={() => setLensFocus(active ? null : node.provider)}
        >
          <Eye size={15} aria-hidden className="shrink-0" />
          {active ? `Showing the map as ${node.name}` : `Show the map as ${node.name}`}
        </Button>
      </div>

      {tracked
        ? VISIBILITY_ORDER.map((visibility) => {
            const matching = skills.filter(
              (skill) => skill.visibility[node.provider] === visibility,
            );
            if (matching.length === 0) return null;
            return (
              <ProviderSkillBucket
                key={visibility}
                visibility={visibility}
                matching={matching}
                lane={lane}
              />
            );
          })
        : null}
    </>
  );
}

export function OverviewTab({ index, node }: { index: AtlasIndex; node: AtlasNode }) {
  const home = index.atlas.home;
  switch (node.kind) {
    case "skill":
      return (
        <>
          <DetailsMeta node={node} />
          <SkillOverview index={index} node={node} />
          <Links index={index} node={node} />
        </>
      );
    case "provider":
      return (
        <>
          <DetailsMeta node={node} />
          <ProviderOverview key={node.id} index={index} node={node} />
          <Links index={index} node={node} />
        </>
      );
    case "mcp":
      return (
        <>
          <DetailsMeta node={node} />
          <Facts
            rows={[
              [node.transport === "http" ? "Connects to" : "Runs", node.target ?? "Unknown"],
              [
                "Registered in",
                node.registeredIn.length > 0 ? (
                  <span key="providers" className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {node.registeredIn.map((provider) => (
                      <span key={provider} className="inline-flex items-center gap-1.5">
                        <ProviderLogo
                          provider={provider}
                          size={13}
                          className="shrink-0 text-ink-primary"
                        />
                        {PROVIDER_LABEL[provider]}
                      </span>
                    ))}
                  </span>
                ) : (
                  "No provider config"
                ),
              ],
              ...(node.registry
                ? ([
                    ["Customization", node.registry.customization],
                    ["Source", node.registry.source],
                    [
                      "Location",
                      <PathText
                        key="location"
                        path={node.registry.location}
                        className="text-[0.78125rem]"
                      />,
                    ],
                  ] as [string, ReactNode][])
                : ([["Registry", "Not listed"]] as [string, ReactNode][])),
            ]}
          />
          <p className="mt-3 text-[0.8125rem] text-ink-muted">
            Arguments, headers and environment values are never read into this app.
          </p>
          <Links index={index} node={node} />
        </>
      );
    case "tool": {
      const toolSize = [
        node.fileCount > 0 ? plural(node.fileCount, "file") : null,
        node.bytes > 0 ? formatBytes(node.bytes) : null,
      ]
        .filter(Boolean)
        .join(", ");
      return (
        <>
          <DetailsMeta node={node} />
          <Facts
            rows={[
              ["Kind", node.isFolder ? "Folder" : "Script"],
              ...(toolSize ? ([["Size", toolSize]] as [string, ReactNode][]) : []),
              ["Path", <PathValue key="path" abs={node.path} home={home} label="Copy path" />],
            ]}
          />
          <Links index={index} node={node} />
        </>
      );
    }
    case "doc": {
      const file = node.files[0];
      const docSize =
        file?.lines === null
          ? file.bytes > 0
            ? formatBytes(file.bytes)
            : ""
          : [
              file?.lines ? plural(file.lines, "line") : null,
              file?.tokens ? `about ${formatNumber(file.tokens)} tokens` : null,
            ]
              .filter(Boolean)
              .join(", ");
      return (
        <>
          <DetailsMeta node={node} />
          <Facts
            rows={[
              ...(docSize ? ([["Size", docSize]] as [string, ReactNode][]) : []),
              ...(node.lastDated
                ? ([["Last dated", formatDate(node.lastDated)]] as [string, ReactNode][])
                : []),
              ["Last edited", formatRelative(node.modifiedAt)],
              ["Path", <PathValue key="path" abs={node.path} home={home} label="Copy path" />],
            ]}
          />
          <Links index={index} node={node} />
        </>
      );
    }
  }
}
