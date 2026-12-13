/**
 * Container primitives: cards, panels, empty/loading states, progress, spinner.
 *
 * Naming note: the project spec calls the busy state `LoadingIndicator`; it
 * lives here (and is re-exported under that name) because it is a container-level
 * affordance rather than a chat part.
 */
import { AlertTriangle, Inbox, Loader2, RefreshCw, WifiOff } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button } from "@/components/ui/Button.jsx";

export function Card({ className, as: Tag = "div", ...rest }) {
  return <Tag className={cn("panel overflow-hidden", className)} {...rest} />;
}

export function CardHeader({ title, subtitle, actions, icon, className, dense = false }) {
  return (
    <div
      className={cn(
        "flex flex-col gap-3 border-b border-line bg-surface-2/60 sm:flex-row sm:items-start sm:justify-between",
        dense ? "px-3 py-2" : "px-4 py-3",
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        {icon ? <span className="mt-0.5 text-muted">{icon}</span> : null}
        <div className="min-w-0">
          <h2 className="display truncate text-[15px] leading-tight">{title}</h2>
          {subtitle ? <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{subtitle}</p> : null}
        </div>
      </div>
      {actions ? <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">{actions}</div> : null}
    </div>
  );
}

export function CardBody({ className, children, ...rest }) {
  return (
    <div className={cn("p-4", className)} {...rest}>
      {children}
    </div>
  );
}

/** Label/value tile used on the dashboard; `hint` becomes the tooltip title. */
export function StatTile({ label, value, hint, icon, tone = "neutral", className }) {
  const accent =
    tone === "danger"
      ? "text-[color:var(--danger)]"
      : tone === "warn"
        ? "text-[color:var(--warn)]"
        : tone === "ok"
          ? "text-[color:var(--ok)]"
          : "text-ink";
  return (
    // `edge-glow` puts a hairline accent along the top: at four-to-six tiles per
    // row, that one detail is what stops the grid reading as a spreadsheet.
    <div className={cn("panel edge-glow group p-3.5 transition-shadow duration-200 hover:shadow-md", className)} title={hint}>
      <div className="flex items-center justify-between gap-2 text-muted">
        <span className="eyebrow">{label}</span>
        {icon ? (
          <span className="text-muted transition-colors duration-200 group-hover:text-[color:var(--brand)]">{icon}</span>
        ) : null}
      </div>
      <div className={cn("display mt-1.5 text-[26px] leading-none tabular-nums", accent)}>{value}</div>
    </div>
  );
}

/** Determinate progress bar; `value` is 0..100, `null` renders the indeterminate form. */
export function Progress({ value, tone = "brand", className, label }) {
  const known = Number.isFinite(value);
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={known ? Math.round(value) : undefined}
      aria-label={label}
      className={cn("relative h-1.5 w-full overflow-hidden rounded-full bg-surface-3", className)}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-500 ease-out",
          tone === "danger" ? "bg-[color:var(--danger)]" : tone === "ok" ? "bg-[color:var(--ok)]" : "bg-accent",
          !known && "w-1/3 animate-[shimmer_1.4s_linear_infinite]",
        )}
        style={known ? { width: `${Math.max(2, Math.min(100, value))}%` } : undefined}
      />
    </div>
  );
}

export function Spinner({ className, label = "Loading" }) {
  return (
    <span role="status" aria-live="polite" className={cn("inline-flex items-center gap-2 text-muted", className)}>
      <Loader2 className="size-4 animate-spin" aria-hidden />
      <span className="sr-only">{label}</span>
    </span>
  );
}

/**
 * The generic "nothing to show" panel. Every list in the app routes through it so
 * a first-run user gets an explanation and a next action instead of a blank page.
 */
export function EmptyState({
  icon: Icon = Inbox,
  title = "Nothing here yet",
  description,
  action,
  secondaryAction,
  tone = "neutral",
  className,
}) {
  const ring =
    tone === "danger"
      ? "border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] text-[color:var(--danger)]"
      : tone === "warn"
        ? "border-[color:color-mix(in_oklab,var(--warn)_35%,transparent)] text-[color:var(--warn)]"
        : "border-line text-muted";
  return (
    <div className={cn("flex flex-col items-center justify-center gap-3 px-6 py-12 text-center", className)}>
      <span className={cn("grid size-11 place-items-center rounded-xl border bg-surface-2", ring)}>
        <Icon className="size-5" aria-hidden />
      </span>
      <div className="max-w-md">
        <p className="text-sm font-semibold text-ink">{title}</p>
        {description ? <p className="mt-1 text-[13px] leading-relaxed text-muted">{description}</p> : null}
      </div>
      {action || secondaryAction ? (
        <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
          {action}
          {secondaryAction}
        </div>
      ) : null}
    </div>
  );
}

/** Retry affordance for failed queries; keeps errors recoverable, not fatal. */
export function ErrorState({ title = "Could not load this", error, onRetry, className }) {
  const detail = typeof error === "string" ? error : (error?.message ?? "");
  const offline = /cannot reach|network|502|timeout/i.test(detail);
  return (
    <EmptyState
      className={className}
      tone="danger"
      icon={offline ? WifiOff : AlertTriangle}
      title={title}
      description={detail || "The backend did not answer. Check that uvicorn is running on port 8003."}
      action={
        onRetry ? (
          <Button variant="secondary" size="sm" icon={<RefreshCw className="size-3.5" />} onClick={onRetry}>
            Try again
          </Button>
        ) : null
      }
    />
  );
}

/** Table/list shimmer rows - better than a spinner for a 200 ms load. */
export function SkeletonRows({ rows = 6, className }) {
  return (
    <div className={cn("space-y-2", className)} aria-hidden>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="skeleton h-11 w-full" style={{ opacity: 1 - index * 0.08 }} />
      ))}
    </div>
  );
}
