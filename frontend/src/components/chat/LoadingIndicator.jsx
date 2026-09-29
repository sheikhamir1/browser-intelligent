/**
 * Busy affordance for the chat ("LoadingIndicator" in the project spec).
 *
 * Three levels, because "loading" is not one thing here:
 *   - `phase` (idle|preparing|searching|answering|error) drives the label, so the
 *     user can tell "the server is fetching passages" from "the model is typing";
 *   - `stageMessage` is the backend's own sentence from the `status` SSE event;
 *   - `compact` renders the one-line variant used under a streaming answer.
 */
import { motion } from "framer-motion";
import { AlertTriangle, BrainCircuit, Search, Sparkles } from "lucide-react";

import { cn } from "@/lib/format.js";

const PHASES = {
  preparing: { icon: BrainCircuit, label: "Preparing the request" },
  searching: { icon: Search, label: "Searching your saved pages" },
  answering: { icon: Sparkles, label: "Writing the answer" },
  error: { icon: AlertTriangle, label: "Something went wrong" },
};

function Dots() {
  return (
    <span className="ms-1 inline-flex items-center gap-1 align-middle" aria-hidden>
      {[0, 1, 2].map((index) => (
        <motion.span
          key={index}
          className="size-1 rounded-full bg-current"
          animate={{ opacity: [0.25, 1, 0.25] }}
          transition={{ duration: 1.1, repeat: Infinity, delay: index * 0.18 }}
        />
      ))}
    </span>
  );
}

export function LoadingIndicator({ phase = "preparing", stageMessage, elapsedMs, compact = false, className }) {
  const config = PHASES[phase] ?? PHASES.preparing;
  const Icon = config.icon;
  const error = phase === "error";
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "flex items-center gap-2 text-muted",
        compact ? "text-[12px]" : "rounded-xl border border-line bg-surface-2/70 px-3 py-2 text-[13px]",
        error && "text-[color:var(--danger)]",
        className,
      )}
    >
      <Icon className={cn("size-3.5 shrink-0", !error && "animate-pulse")} aria-hidden />
      <span className="truncate">{stageMessage || config.label}</span>
      {!error ? <Dots /> : null}
      {elapsedMs ? <span className="ms-auto font-mono text-[11px] tabular-nums opacity-70">{(elapsedMs / 1000).toFixed(1)}s</span> : null}
    </div>
  );
}

/** Three-line shimmer used while the transcript is still in the cache. */
export function AnswerSkeleton() {
  return (
    <div className="space-y-2" aria-hidden>
      <div className="skeleton h-3.5 w-[92%]" />
      <div className="skeleton h-3.5 w-[78%]" />
      <div className="skeleton h-3.5 w-[64%]" />
    </div>
  );
}

export default LoadingIndicator;
