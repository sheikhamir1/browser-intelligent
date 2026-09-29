/**
 * Ingestion job progress.
 *
 * The backend exposes `progress: {total, embedded, failed, percent, eta_seconds}`
 * on both the job row and the watch endpoint; every view (table row, drawer,
 * dashboard feed, ingest dialog result) renders it through this one component so
 * "37% embedded" means the same thing everywhere.
 */
import { AlertCircle, CheckCircle2, Clock, Loader2 } from "lucide-react";

import { cn, duration, percent } from "@/lib/format.js";
import { Badge, StatusBadge } from "@/components/ui/Button.jsx";
import { Progress } from "@/components/ui/Surfaces.jsx";
import { isJobActive } from "@/hooks/queries.js";

/** status -> icon, so a row reads at a glance even without colour. */
function IconFor({ status, className }) {
  const value = String(status ?? "").toLowerCase();
  if (value === "failed") return <AlertCircle className={cn("size-3.5 text-[color:var(--danger)]", className)} aria-hidden />;
  if (["embedded", "completed", "done", "ready"].includes(value)) return <CheckCircle2 className={cn("size-3.5 text-[color:var(--ok)]", className)} aria-hidden />;
  if (isJobActive(value)) return <Loader2 className={cn("size-3.5 animate-spin text-[color:var(--warn)]", className)} aria-hidden />;
  return <Clock className={cn("size-3.5 text-muted", className)} aria-hidden />;
}

/**
 * The backend reports job progress in two shapes: the *document* payload embeds a
 * flat `job` object (`{status, total_chunks, embedded_chunks, percent}`), while
 * `GET /api/ingest/status/{id}` returns a nested `progress` object. Every view
 * takes either, so both feed the same bar.
 */
export function normaliseJob(job) {
  if (!job) return { status: "unknown", total: 0, embedded: 0, failed: 0, percent: null, eta_seconds: null };
  const progress = job.progress ?? {};
  const total = Number(progress.total ?? job.total_chunks) || 0;
  const embedded = Number(progress.embedded ?? job.embedded_chunks) || 0;
  const failed = Number(progress.failed ?? job.failed_chunks) || 0;
  const explicit = Number(progress.percent ?? job.percent);
  const status = job.status ?? job.ingestion_status ?? "unknown";
  let percent = Number.isFinite(explicit) ? Math.max(0, Math.min(100, explicit)) : null;
  if (percent === null && total > 0) percent = Math.round(((embedded + failed) / total) * 100);
  if (percent === null && String(status).toLowerCase() === "failed") percent = 100;
  return {
    status,
    total,
    embedded,
    failed,
    percent,
    eta_seconds: Number.isFinite(Number(progress.eta_seconds)) ? Number(progress.eta_seconds) : null,
    duration_ms: Number.isFinite(Number(job.duration_ms)) ? Number(job.duration_ms) : null,
    error_message: job.error_message ?? job.error ?? null,
    error_details: job.error_details ?? null,
  };
}

export function progressOf(job) {
  return normaliseJob(job).percent;
}

/**
 * @param {{job?: object, status?: string, progress?: object, variant?: "row"|"card"|"bar",
 *          showEta?: boolean, className?: string}} props
 * `job` is the row from `GET /api/documents/{id}` or `/api/ingest/status/{id}`.
 */
export function JobProgress({ job, variant = "row", showEta = true, className }) {
  const counters = normaliseJob(job);
  const status = counters.status;
  const value = counters.percent;
  const active = isJobActive(status);
  const failed = String(status).toLowerCase() === "failed";

  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex items-center gap-1.5">
        <IconFor status={status} />
        <StatusBadge status={status} />
        {Number.isFinite(value) && active ? <span className="font-mono text-[11px] text-muted tabular-nums">{Math.round(value)}%</span> : null}
        {showEta && active && counters.eta_seconds && counters.eta_seconds > 0 ? (
          <Badge tone="neutral" className="hidden sm:inline-flex">
            ~{duration(counters.eta_seconds * 1000)} left
          </Badge>
        ) : null}
        {!active && counters.duration_ms > 0 ? (
          <span className="hidden font-mono text-[11px] text-muted sm:inline">{duration(counters.duration_ms)}</span>
        ) : null}
      </div>

      {variant !== "bar" ? (
        <Progress value={value} tone={failed ? "danger" : active ? "brand" : "ok"} className="mt-1.5" label={`Embedding progress ${percent(value, { scale: false })}`} />
      ) : null}

      {counters.total > 0 || counters.failed > 0 ? (
        <p className="mt-1 font-mono text-[11px] text-muted tabular-nums">
          {counters.embedded}/{counters.total} chunks embedded
          {counters.failed ? <span className="text-[color:var(--danger)]"> · {counters.failed} failed</span> : null}
        </p>
      ) : null}

      {failed && counters.error_message ? (
        <p
          className="mt-1 line-clamp-2 text-[11px] leading-snug text-[color:var(--danger)]"
          title={counters.error_details ? JSON.stringify(counters.error_details) : String(counters.error_message)}
        >
          {String(counters.error_message)}
        </p>
      ) : null}
    </div>
  );
}

export default JobProgress;
