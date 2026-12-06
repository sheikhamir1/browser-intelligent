/**
 * Glossary term (F-USR-03): a dotted-underline label whose tooltip defines
 * the concept in plain language. Keyboard-focusable so the definition is
 * reachable without a mouse; unknown keys render the label plainly.
 */
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { glossaryTerm } from "@/lib/glossary.js";
import { cn } from "@/lib/format.js";

export function Term({ term, children, className }) {
  const definition = glossaryTerm(term);
  const label = children ?? term;
  if (!definition) return <span className={className}>{label}</span>;
  return (
    <Tooltip content={definition}>
      <span
        tabIndex={0}
        className={cn(
          "cursor-help underline decoration-dotted decoration-muted underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--brand)] rounded-sm",
          className,
        )}
      >
        {label}
      </span>
    </Tooltip>
  );
}

export default Term;
