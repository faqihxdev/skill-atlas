/** A quiet row of pressed-state buttons, one per option, for switching how something is shown. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex max-w-full flex-wrap items-center gap-0.5">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            className={`min-h-[min(1.75rem,36px)] rounded-md border px-[8px] py-[2px] text-[0.75rem] leading-tight pressable touch:min-h-[44px] touch:min-w-[44px] touch:px-[12px] ${
              active
                ? "border-control-edge bg-surface-elevated font-medium text-ink-primary"
                : "border-transparent text-ink-muted hover:text-ink-primary"
            }`}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
