import { Menu } from "@base-ui/react/menu";
import { ChevronDown, FolderGit2, Globe, Plus } from "lucide-react";
import { switchWorkspace } from "../../shared/api/queries.ts";
import { useUi } from "../../shared/state/ui.ts";
import { GLOBAL_WORKSPACE, useWorkspace } from "../../shared/state/workspace.ts";
import { RadioMenu } from "../../shared/ui/PanelMenus.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";

/**
 * Switches the map between the global setup and a project's. Its code loads only once a project
 * workspace exists, so a global-only setup has no extra control or bytes.
 */
export function WorkspaceMenu({ index }: { index: AtlasIndex }) {
  const active = useWorkspace((state) => state.active);
  const workspaces = (index.atlas.workspaces ?? []).filter((item) => item.exists);
  if (workspaces.length === 0) return null;
  const current = workspaces.find((item) => item.id === active);
  const name = current?.name ?? "Global";
  const label = `Workspace: ${name}`;
  const options = [
    {
      id: GLOBAL_WORKSPACE,
      label: "Global",
      detail: "Your whole setup",
      icon: <Globe size={14} aria-hidden className="shrink-0 text-ink-muted" />,
    },
    ...workspaces.map((item) => ({
      id: item.id,
      label: item.name,
      detail: item.path,
      detailPath: true,
      icon: <FolderGit2 size={14} aria-hidden className="shrink-0 text-ink-muted" />,
    })),
  ];
  return (
    <RadioMenu
      label="Workspace"
      value={current ? current.id : GLOBAL_WORKSPACE}
      options={options}
      onChange={switchWorkspace}
      footer={[
        {
          label: "Add project…",
          icon: <Plus size={14} aria-hidden className="shrink-0 text-ink-muted" />,
          opener: true,
          run: () => useUi.getState().openPreferences("workspaces"),
        },
      ]}
      trigger={
        <Tip label={label} side="bottom">
          <Menu.Trigger
            aria-label={label}
            data-workspace-menu
            data-wide-control
            className={`pressable inline-flex shrink-0 items-center justify-center gap-1 rounded-md px-[8px] text-[0.8125rem] hover:bg-surface-elevated hover:text-ink-primary aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary ${
              current ? "font-medium text-ink-primary" : "text-ink-secondary @max-[640px]/map:px-0"
            }`}
          >
            {current ? (
              <FolderGit2 size={15} aria-hidden className="shrink-0" />
            ) : (
              <Globe size={15} aria-hidden className="shrink-0" />
            )}
            <span
              className={
                current
                  ? "max-w-[10rem] truncate @max-[640px]/map:max-w-[6.5rem]"
                  : "max-w-[10rem] truncate @max-[640px]/map:hidden"
              }
            >
              {name}
            </span>
            <ChevronDown size={12} aria-hidden className="shrink-0 @max-[640px]/map:hidden" />
          </Menu.Trigger>
        </Tip>
      }
    />
  );
}
