/**
 * The header of a side panel (conversation history, citation rail, tag facets,
 * search scope, docs files).
 *
 * Why this exists: every rail used to hand-roll its own `<header>` with its own
 * padding (`py-2` here, `py-1.5` there), which made the top border of every
 * column sit at a different height. Rails are mounted side by side with a page
 * `Header`, so one shared height is the only way the horizontal rules line up
 * across the whole shell.
 *
 * `h-14` is deliberate: it is the same token as `Header` and the sidebar's
 * identity block, so sidebar, page header and every rail share one baseline.
 */
import { cn } from "@/lib/format.js";

export function PanelHeader({ title, count, actions, icon, className, children }) {
  return (
    <header
      className={cn(
        "flex h-14 shrink-0 items-center gap-2 border-b border-line px-3",
        className,
      )}
    >
      {icon ? <span className="shrink-0 text-muted">{icon}</span> : null}
      <h2 className="min-w-0 truncate text-[11px] font-semibold tracking-[0.08em] text-muted uppercase">{title}</h2>
      {count !== undefined && count !== null ? (
        <span className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-ink-soft">
          {count}
        </span>
      ) : null}
      {children}
      {actions ? <div className="ms-auto flex shrink-0 items-center gap-1">{actions}</div> : null}
    </header>
  );
}

export default PanelHeader;
