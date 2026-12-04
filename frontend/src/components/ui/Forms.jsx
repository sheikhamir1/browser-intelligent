/**
 * Form controls.
 *
 * All of them are uncontrolled-friendly wrappers around native elements so that
 * a11y (labels, keyboard, IME, autofill) comes from the browser, plus a couple of
 * Radix-backed controls (switch, slider, segmented tabs) where a native element
 * would not be feasible.
 */
import { useId } from "react";
import * as SwitchPrimitive from "@radix-ui/react-switch";
import * as SliderPrimitive from "@radix-ui/react-slider";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { ChevronDown } from "lucide-react";

import { cn } from "@/lib/format.js";

const controlBase =
  "w-full rounded-lg border border-line bg-surface-2 px-3 text-sm text-ink placeholder:text-muted/80 " +
  "transition-colors hover:border-line-strong focus:border-accent focus:bg-surface focus:outline-none " +
  "disabled:cursor-not-allowed disabled:opacity-60";

export function Field({ label, hint, error, htmlFor, required, className, children, addon }) {
  return (
    <div className={cn("space-y-1.5", className)}>
      {label ? (
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor={htmlFor} className="text-[12.5px] font-medium text-ink-soft">
            {label}
            {required ? <span className="ms-1 text-[color:var(--danger)]">*</span> : null}
          </label>
          {addon}
        </div>
      ) : null}
      {children}
      {/* Errors win over hints; both are wired to the control via aria-describedby. */}
      {error ? (
        <p className="text-[12px] text-[color:var(--danger)]">{error}</p>
      ) : hint ? (
        <p className="text-[12px] leading-relaxed text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export function Input({ className, invalid, ...rest }) {
  return (
    <input
      className={cn(controlBase, "h-9.5", invalid && "border-[color:var(--danger)]", className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

export function Textarea({ className, rows = 4, autoGrow = false, invalid, ...rest }) {
  return (
    <textarea
      rows={rows}
      className={cn(
        controlBase,
        "py-2 leading-relaxed",
        autoGrow && "resize-y",
        invalid && "border-[color:var(--danger)]",
        className,
      )}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
}

/**
 * Native select with a custom chevron. Native because it inherits the OS
 * keyboard/IME behaviour, which a listbox re-implementation never quite matches.
 */
export function Select({ className, children, ...rest }) {
  return (
    <div className="relative">
      <select className={cn(controlBase, "h-9.5 cursor-pointer appearance-none pe-8", className)} {...rest}>
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted" />
    </div>
  );
}

/**
 * @param {{bare?: boolean}} props `bare` drops the label/description block and
 *   renders only the switch, for rows that already own their label (the search
 *   lab's control grid lines the switch up with the sliders that way).
 */
export function Switch({ label, description, checked, onCheckedChange, disabled, id: idProp, bare = false, className, ...rest }) {
  const fallbackId = useId();
  const id = idProp ?? fallbackId;

  if (bare) {
    return (
      <SwitchPrimitive.Root
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={label}
        className={cn(
          "relative h-5.5 w-10 shrink-0 cursor-pointer rounded-full border transition-colors",
          "data-[state=checked]:border-transparent data-[state=checked]:bg-accent",
          "data-[state=unchecked]:border-line-strong data-[state=unchecked]:bg-surface-3",
          "disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
        {...rest}
      >
        <SwitchPrimitive.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-5" />
      </SwitchPrimitive.Root>
    );
  }

  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <label htmlFor={id} className="block text-[13px] font-medium text-ink">
          {label}
        </label>
        {description ? <p className="mt-0.5 text-[12px] leading-relaxed text-muted">{description}</p> : null}
      </div>
      <SwitchPrimitive.Root
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        className={cn(
          "relative mt-0.5 h-5.5 w-10 shrink-0 cursor-pointer rounded-full border transition-colors",
          "data-[state=checked]:border-transparent data-[state=checked]:bg-accent",
          "data-[state=unchecked]:border-line-strong data-[state=unchecked]:bg-surface-3",
          "disabled:cursor-not-allowed disabled:opacity-60",
          className,
        )}
        {...rest}
      >
        <SwitchPrimitive.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-5" />
      </SwitchPrimitive.Root>
    </div>
  );
}

/**
 * Slider with a numeric readout. `format` keeps units (%, tokens, ms) in one place
 * instead of repeating them at every call site.
 */
export function Slider({ label, hint, value, onValueChange, min = 0, max = 1, step = 1, format = String, disabled }) {
  const shown = Number.isFinite(value) ? format(value) : "-";
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12.5px] font-medium text-ink-soft">{label}</span>
        <span className="font-mono text-[12px] text-ink tabular-nums">{shown}</span>
      </div>
      <SliderPrimitive.Root
        value={[Number.isFinite(value) ? value : min]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={([next]) => onValueChange?.(next)}
        className="relative flex h-5 w-full touch-none select-none items-center"
      >
        <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-surface-3">
          <SliderPrimitive.Range className="absolute h-full bg-accent" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb className="block size-4 rounded-full border-2 border-accent bg-surface shadow transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-[color:var(--accent)]" />
      </SliderPrimitive.Root>
      {hint ? <p className="text-[12px] leading-relaxed text-muted">{hint}</p> : null}
    </div>
  );
}

/** Radio-style tab group (segmented control). Backed by Radix tabs for a11y. */
export function Segmented({ value, onValueChange, items, size = "sm", className, "aria-label": ariaLabel }) {
  return (
    <TabsPrimitive.Root value={value} onValueChange={onValueChange} className={cn("w-auto", className)}>
      <TabsPrimitive.List
        aria-label={ariaLabel}
        className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-surface-2 p-0.5"
      >
        {items.map((item) => {
          const key = typeof item === "string" ? item : item.value;
          const label = typeof item === "string" ? item : (item.label ?? item.value);
          return (
            <TabsPrimitive.Trigger
              key={key}
              value={key}
              className={cn(
                "rounded-md px-2.5 font-medium text-muted transition-colors",
                size === "sm" ? "h-7 text-[12.5px]" : "h-8 text-[13.5px]",
                "data-[state=active]:bg-surface data-[state=active]:text-ink data-[state=active]:shadow-sm",
                "hover:text-ink-soft",
              )}
            >
              {label}
            </TabsPrimitive.Trigger>
          );
        })}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}

/**
 * Keyboard shortcut hint (the little `⌘K` box). Rendered as a plain span so it can
 * live inside buttons without nesting interactive elements.
 */
export function Kbd({ children, className }) {
  return (
    <kbd
      className={cn(
        "rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-muted",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/** Single-line text field with a leading icon and a clear button (search boxes). */
export function SearchInput({ value, onChange, placeholder = "Search...", className, autoFocus, onKeyDown, icon }) {
  const id = useId();
  return (
    <div className={cn("relative flex items-center", className)}>
      <span className="pointer-events-none absolute left-2.5 text-muted" aria-hidden>
        {icon}
      </span>
      <input
        id={id}
        type="search"
        // `results={0}` stops WebKit from drawing its own magnifier + clear button.
        results={0}
        value={value}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        className={cn(controlBase, "h-9.5 pl-8.5 [&::-webkit-search-cancel-button]:appearance-none")}
      />
      {value ? (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => onChange("")}
          className="absolute right-2 rounded p-1 text-muted hover:bg-surface-3 hover:text-ink"
        >
          ×
        </button>
      ) : null}
    </div>
  );
}
