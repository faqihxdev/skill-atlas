import { Menu } from "@base-ui/react/menu";
import { Check, Eye, Moon, Settings2, Sun, SunMoon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { ProviderId } from "../../../shared/atlas.ts";
import { useUi, type Theme } from "../state/ui.ts";
import type { AtlasIndex } from "../utils/atlasIndex.ts";
import { POPOVER_COLLISION_PADDING } from "../utils/desktop.ts";
import { PROVIDER_LABEL } from "../utils/format.ts";
import { PathLine } from "./PathText.tsx";
import { ProviderLogo } from "./ProviderLogos.tsx";
import { ScrollBox } from "./ScrollBox.tsx";
import { Tip } from "./Tip.tsx";

const THEMES: { id: Theme; label: string }[] = [
  { id: "system", label: "Follow the system" },
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
];

// On touch a row is a 44 px target, in px so 200% text cannot double it.
const MENU_ITEM =
  "flex cursor-default items-center gap-2 rounded-md px-2.5 py-1.5 text-[0.875rem] text-ink outline-none touch:min-h-[44px] data-[highlighted]:bg-surface-elevated data-[highlighted]:text-ink-primary data-[highlighted]:shadow-[inset_0_0_0_1px_var(--color-control-edge)] data-[disabled]:opacity-50";
const MENU_POPUP =
  "overlay-popup flex max-h-(--available-height) max-w-(--available-width) min-w-[min(14rem,var(--available-width))] origin-(--transform-origin) flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-popover outline-none";

function providerOptions(
  index: AtlasIndex,
): { id: ProviderId | "all"; label: string; icon: ReactNode }[] {
  const providers = index.atlas.nodes.filter((node) => node.kind === "provider");
  if (providers.length === 0) return [];
  return [
    {
      id: "all",
      label: "Every provider",
      icon: <Eye size={14} aria-hidden className="shrink-0 text-ink-muted" />,
    },
    ...providers.map((node) => ({
      id: node.provider,
      label: `As ${PROVIDER_LABEL[node.provider]}`,
      icon: <ProviderLogo provider={node.provider} size={14} className="shrink-0" />,
    })),
  ];
}

export function RadioMenu<T extends string>({
  label,
  value,
  options,
  onChange,
  note,
  trigger,
  footer,
}: {
  label: string;
  value: T;
  options: { id: T; label: string; icon?: ReactNode; detail?: string; detailPath?: boolean }[];
  onChange: (value: T) => void;
  note?: string;
  trigger: ReactNode;
  /** Rows after the choices, under a separator, that do something rather than choose. */
  footer?: { label: string; icon: ReactNode; keys?: string; opener?: boolean; run: () => void }[];
}) {
  // The trigger dips as it opens, and a popup anchored to it is placed again on every frame.
  const anchor = useRef<HTMLSpanElement>(null);
  return (
    <Menu.Root>
      <span ref={anchor} className="inline-flex shrink-0">
        {trigger}
      </span>
      <Menu.Portal>
        <Menu.Positioner
          anchor={anchor}
          sideOffset={10}
          align="start"
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Menu.Popup className={MENU_POPUP} aria-label={label}>
            <ScrollBox
              fadeBg="surface"
              className="min-h-0 max-h-[inherit] flex-auto"
              viewportClassName="p-1"
              viewportTabIndex={-1}
            >
              <Menu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
                {options.map((option) => (
                  <Menu.RadioItem
                    key={option.id}
                    value={option.id}
                    className={MENU_ITEM}
                    closeOnClick
                  >
                    {option.icon}
                    {option.detail ? (
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{option.label}</span>
                        {option.detailPath ? (
                          <span className="flex max-w-[18rem] text-[0.75rem] text-ink-muted">
                            <PathLine path={option.detail} />
                          </span>
                        ) : (
                          <span className="max-w-[18rem] truncate font-mono text-[0.75rem] text-ink-muted">
                            {option.detail}
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="flex-1">{option.label}</span>
                    )}
                    <Menu.RadioItemIndicator>
                      <Check size={14} aria-hidden />
                    </Menu.RadioItemIndicator>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
              {footer && footer.length > 0 ? (
                <>
                  <Menu.Separator className="mx-1 my-1 h-px bg-hairline" />
                  {footer.map((item) => (
                    <Menu.Item
                      key={item.label}
                      className={MENU_ITEM}
                      onClick={item.run}
                      {...(item.opener ? { "data-preferences-opener": "" } : {})}
                    >
                      {item.icon}
                      <span className="flex-1">{item.label}</span>
                      {item.keys ? (
                        <kbd className="font-sans text-[0.75rem] text-ink-muted touch:hidden">
                          {item.keys}
                        </kbd>
                      ) : null}
                    </Menu.Item>
                  ))}
                </>
              ) : null}
              {note ? (
                <p className="max-w-56 px-2.5 pt-1.5 pb-1 text-[0.78125rem] leading-snug text-ink-muted">
                  {note}
                </p>
              ) : null}
            </ScrollBox>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function LensMenu({ index }: { index: AtlasIndex }) {
  const lens = useUi((state) => (state.mapFocus?.kind === "lens" ? state.mapFocus.provider : null));
  const setLensFocus = useUi((state) => state.setLensFocus);
  const options = providerOptions(index);
  if (options.length === 0) return null;
  const current = lens ? `As ${PROVIDER_LABEL[lens]}` : "Every provider";
  const active = lens !== null;

  return (
    <RadioMenu
      label="Show the map as"
      value={lens ?? "all"}
      options={options}
      onChange={(next) => setLensFocus(next === "all" ? null : next)}
      note="Dims what that provider does not load or register."
      trigger={
        <Tip label={`Provider lens: ${current}`} side="bottom">
          <Menu.Trigger
            aria-label={`Provider lens: ${current}`}
            className={`pressable inline-flex shrink-0 items-center justify-center rounded-md ${
              active
                ? "bg-ink-primary text-canvas hover:opacity-88"
                : "text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary"
            }`}
          >
            {lens ? <ProviderLogo provider={lens} size={16} /> : <Eye size={16} aria-hidden />}
          </Menu.Trigger>
        </Tip>
      }
    />
  );
}

export function ThemeMenu() {
  const theme = useUi((state) => state.theme);
  const setTheme = useUi((state) => state.setTheme);
  const [initialTheme] = useState(theme);
  const [changed, setChanged] = useState(false);
  if (!changed && theme !== initialTheme) setChanged(true);
  const ThemeIcon = theme === "system" ? SunMoon : theme === "dark" ? Moon : Sun;
  const label = `Theme: ${THEMES.find((item) => item.id === theme)?.label ?? ""}`;

  return (
    <RadioMenu
      label="Theme"
      value={theme}
      options={THEMES}
      onChange={setTheme}
      footer={[
        {
          label: "Preferences…",
          icon: <Settings2 size={14} aria-hidden className="shrink-0 text-ink-muted" />,
          keys: "Ctrl ,",
          opener: true,
          run: () => useUi.getState().openPreferences(),
        },
      ]}
      trigger={
        <Tip label={label} side="bottom">
          <Menu.Trigger
            aria-label={label}
            className="pressable inline-flex shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary aria-expanded:bg-surface-elevated aria-expanded:text-ink-primary"
          >
            <ThemeIcon key={theme} size={16} aria-hidden className={changed ? "pop" : undefined} />
          </Menu.Trigger>
        </Tip>
      }
    />
  );
}
