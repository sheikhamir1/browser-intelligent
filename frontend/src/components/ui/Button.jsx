/**
 * Buttons, badges and chips.
 *
 * `buttonStyles` is exported next to the component so links (`<Link>`) and
 * dropdown triggers can borrow the exact same visual language without nesting a
 * button inside an anchor (which is invalid HTML and mis-clicks).
 */
import { forwardRef } from "react";
import { cva } from "class-variance-authority";
import { Loader2 } from "lucide-react";

import { cn, friendlyStatus } from "@/lib/format.js";

export const buttonStyles = cva(
  // Shared base: layout, focus ring, disabled behaviour, press feedback.
  "group/btn relative inline-flex items-center justify-center gap-2 rounded-lg border font-medium select-none " +
    "transition-[background,border-color,color,transform,box-shadow,filter] duration-150 " +
    "active:translate-y-px disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        // `accent-gradient` gives every theme its own two-stop CTA; the inset
        // highlight is what makes it read as a lit surface rather than a flat
        // rectangle. Hover lifts the brightness instead of changing colour, so
        // the gradient survives.
        primary:
          "accent-gradient border-transparent text-accent-ink shadow-sm " +
          "shadow-[inset_0_1px_0_rgb(255_255_255/0.22)] hover:brightness-110 hover:shadow-md",
        secondary: "border-line bg-surface-2 text-ink hover:bg-surface-3 hover:border-line-strong",
        ghost: "border-transparent bg-transparent text-ink-soft hover:bg-surface-2 hover:text-ink",
        outline: "border-line-strong bg-transparent text-ink hover:bg-surface-2 hover:border-[color:var(--accent)]",
        danger: "border-transparent bg-danger-solid text-white shadow-sm hover:brightness-110",
        success: "border-transparent bg-ok text-[color:var(--accent-ink)] hover:brightness-110",
      },
      size: {
        sm: "h-8 px-2.5 text-[13px]",
        md: "h-9.5 px-3.5 text-sm",
        lg: "h-11 px-5 text-[15px]",
        icon: "h-9 w-9 p-0",
        "icon-sm": "h-7.5 w-7.5 p-0",
      },
      /** `block` is used by the mobile dialog footers. */
      block: { true: "w-full", false: "" },
    },
    defaultVariants: { variant: "secondary", size: "md", block: false },
  },
);

/**
 * @param {{variant?: keyof typeof buttonStyles.variant, size?: string, loading?: boolean,
 *          icon?: React.ReactNode, children?: React.ReactNode}} props
 */
export const Button = forwardRef(function Button(
  { variant, size, block, loading = false, icon, className, children, type = "button", disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(buttonStyles({ variant, size, block }), className)}
      {...rest}
    >
      {/* While loading we swap the icon for a spinner instead of hiding it, so the
          button does not change width mid-click. */}
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : icon}
      {children ? <span className="truncate">{children}</span> : null}
    </button>
  );
});

export const IconButton = forwardRef(function IconButton(
  { label, variant = "ghost", size = "icon", className, children, ...rest },
  ref,
) {
  return (
    // Every icon-only control must carry an accessible name; we also surface it
    // as a native tooltip so a hover explains an unfamiliar glyph.
    <Button ref={ref} variant={variant} size={size} aria-label={label} title={label} className={className} {...rest}>
      {children}
    </Button>
  );
});

export const badgeStyles = cva(
  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap",
  {
    variants: {
      tone: {
        neutral: "border-line bg-surface-2 text-muted",
        brand: "border-[color:color-mix(in_oklab,var(--brand)_35%,transparent)] bg-[color:var(--accent-soft)] text-ink",
        ok: "border-transparent bg-[color:var(--ok-soft)] text-[color:var(--ok)]",
        warn: "border-transparent bg-[color:var(--warn-soft)] text-[color:var(--warn)]",
        danger: "border-transparent bg-[color:var(--danger-soft)] text-[color:var(--danger)]",
        info: "border-transparent bg-[color:var(--info-soft)] text-[color:var(--info)]",
        outline: "border-line-strong bg-transparent text-ink-soft",
      },
      mono: { true: "font-mono text-[11px]", false: "" },
    },
    defaultVariants: { tone: "neutral", mono: false },
  },
);

/** Small status label. `tone` maps to meaning, never to a colour choice. */
export function Badge({ tone, mono, className, children, ...rest }) {
  return (
    <span className={cn(badgeStyles({ tone, mono }), className)} {...rest}>
      {children}
    </span>
  );
}

/**
 * Removable tag chip - the library filter and the document tag editor share it.
 * `onRemove` turns it into a two-part control with a nested button, so the outer
 * element stays a `<span>` to avoid nested interactive elements.
 */
export function TagChip({ tag, active = false, onClick, onRemove, className }) {
  const interactive = typeof onClick === "function";
  return (
    <span
      role={interactive ? "button" : undefined}
      tabIndex={interactive ? 0 : undefined}
      onClick={interactive ? () => onClick(tag) : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onClick(tag);
              }
            }
          : undefined
      }
      className={cn(
        "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] transition-colors",
        active
          ? "border-[color:color-mix(in_oklab,var(--brand)_45%,transparent)] bg-[color:var(--accent-soft)] text-ink"
          : "border-line bg-surface-2 text-muted",
        interactive && "cursor-pointer hover:text-ink",
        className,
      )}
    >
      {tag}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove ${tag}`}
          onClick={(event) => {
            event.stopPropagation(); // do not also toggle the filter
            onRemove(tag);
          }}
          className="-me-0.5 rounded p-0.5 text-muted hover:bg-surface-3 hover:text-danger"
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

/**
 * Maps backend status strings onto badge tones + labels in one place, so the
 * table, the drawer and the job feed cannot disagree about what "embedded" means.
 */
export const STATUS_TONE = {
  new: "neutral",
  pending: "warn",
  queued: "warn",
  processing: "warn",
  cleaning: "warn",
  chunking: "warn",
  embedding: "info",
  embedded: "ok",
  completed: "ok",
  done: "ok",
  ready: "ok",
  failed: "danger",
  skipped: "neutral",
  duplicate: "info",
  archived: "neutral",
  active: "ok",
  unknown: "neutral",
};

export function StatusBadge({ status, className }) {
  const value = String(status ?? "unknown").toLowerCase();
  return (
    <Badge tone={STATUS_TONE[value] ?? "neutral"} className={className} title={value}>
      {friendlyStatus(value)}
    </Badge>
  );
}
