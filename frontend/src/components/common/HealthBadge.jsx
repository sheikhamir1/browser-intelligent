/**
 * Health chip + boundary.
 *
 * `GET /api/health` returns `{status, version, environment, time, checks:{database,
 * embeddings, llm}}`, where a check is either a short status string or a nested
 * `{status, detail}` object. The badge shows one dot; the tooltip lists what is
 * actually degraded, because "unhealthy" alone never tells you what to fix.
 *
 * ErrorBoundary (same file, second export) keeps a render error in one panel from
 * blanking the whole app - the fallback offers a reload and shows the message.
 */
import { Component } from "react";
import { Activity, AlertTriangle, Database, RefreshCcw, Sparkles, TriangleAlert } from "lucide-react";

import { cn, fullTime } from "@/lib/format.js";
import { useHealth } from "@/hooks/queries.js";
import { Button } from "@/components/ui/Button.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";

const CHECK_META = {
  database: { label: "Postgres + pgvector", icon: Database },
  embeddings: { label: "Embedding provider", icon: Sparkles },
  llm: { label: "Answer model", icon: Activity },
};

function normaliseCheck(value) {
  if (!value || typeof value === "string") return { status: String(value ?? "unknown"), detail: null };
  if (typeof value.ok === "boolean") {
    return { status: value.ok ? "ok" : "error", detail: value.error ?? value.detail ?? value.message ?? null };
  }
  return { status: String(value.status ?? "unknown"), detail: value.detail ?? value.message ?? null };
}

export function HealthBadge({ showLabels = false, className }) {
  const { data, isError, isFetching, refresh, error } = useHealth();
  const checking = isFetching || refresh.isPending;
  const checks = Object.entries(data?.checks ?? {}).map(([key, value]) => [key, normaliseCheck(value)]);
  const degraded = checks.filter(([, check]) => !["ok", "healthy", "up", "ready"].includes(String(check.status).toLowerCase()));
  const offline = isError || !data;

  const tone = offline ? "danger" : degraded.length ? "warn" : "ok";
  const colour =
    tone === "danger"
      ? "bg-[color:var(--danger)]"
      : tone === "warn"
        ? "bg-[color:var(--warn)]"
        : "bg-[color:var(--ok)]";

  const tooltip = offline ? (
    <span className="block max-w-[22rem]">
      The frontend cannot reach the API. {error?.message ?? ""} Start it with{" "}
      <code className="font-mono text-[11px]">uvicorn app.main:app --port 8001</code>.
    </span>
  ) : (
    <div className="min-w-[15rem]">
      <p className="mb-1 font-mono text-[11px]">
        {data?.app_name ?? data?.service ?? "backend"} v{data?.version ?? "?"} · {data?.environment ?? "unknown"}
      </p>
      <ul className="space-y-0.5">
        {checks.map(([key, check]) => {
          const meta = CHECK_META[key] ?? { label: key, icon: Activity };
          const Icon = meta.icon;
          // The check payloads carry provider/model (see GET /api/health). Naming them
          // here is what makes "which model is this deployment actually on?" a
          // hover-away question, and it is how a switched provider becomes visible
          // everywhere in the app rather than only on the Settings page.
          const raw = data?.checks?.[key];
          const arm = raw && typeof raw === "object" ? [raw.provider, raw.model].filter(Boolean).join(" ") : "";
          return (
            <li key={key} className="flex items-center gap-1.5">
              <Icon className="size-3 opacity-70" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{meta.label}</span>
              {arm ? <span className="max-w-[10rem] truncate font-mono text-[10px] text-muted">{arm}</span> : null}
              <span
                className={cn(
                  "font-mono text-[10.5px]",
                  String(check.status).toLowerCase() === "ok" ? "text-[color:var(--ok)]" : "text-[color:var(--danger)]",
                )}
              >
                {check.status}
              </span>
            </li>
          );
        })}
      </ul>
      {degraded.map(([key, check]) =>
        check.detail ? (
          <p key={key} className="mt-1.5 text-[11px] leading-snug text-[color:var(--danger)]">
            {key}: {String(check.detail).slice(0, 160)}
          </p>
        ) : null,
      )}
      <p className="mt-1.5 text-[10.5px] text-muted">last checked {fullTime(data?.time)}</p>
    </div>
  );

  return (
    <Tooltip content={tooltip} side="bottom">
      <button
        type="button"
        onClick={() => refresh.mutate()}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface-2 px-2 py-1 text-[11.5px] font-medium transition-colors hover:bg-surface-3",
          className,
        )}
        aria-label={`Backend health: ${offline ? "unreachable" : degraded.length ? `${degraded.length} degraded` : "healthy"}`}
      >
        <span className={cn("relative grid size-2 place-items-center rounded-full", colour)} aria-hidden>
          {checking ? <RefreshCcw className="absolute size-3 animate-spin text-muted" /> : null}
        </span>
        {offline ? <AlertTriangle className="size-3 text-[color:var(--danger)]" aria-hidden /> : null}
        <span className="hidden sm:inline">
          {showLabels || !offline ? (offline ? "offline" : degraded.length ? "degraded" : "healthy") : "retry"}
        </span>
      </button>
    </Tooltip>
  );
}

/** Class-style boundary: one broken panel should not blank the app. */
export class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Console + (optionally) whatever the operator wired up; never a silent swallow.
    console.error("UI error", error, info?.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const openai = /Failed to fetch|NetworkError/i.test(String(error?.message));
    return (
      <div className="m-3 rounded-xl border border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] bg-[color:var(--danger-soft)]/40 p-4">
        <div className="flex items-start gap-2">
          <TriangleAlert className="mt-0.5 size-4 text-[color:var(--danger)]" aria-hidden />
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-semibold">This panel stopped rendering</p>
            <p className="mt-1 text-[12.5px] leading-relaxed break-words text-ink-soft">{String(error.message || error)}</p>
            {openai ? <p className="mt-1 text-[12px] text-muted">The API was unreachable when this view rendered.</p> : null}
            <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-line bg-surface p-2 font-mono text-[10.5px] text-muted">
              {String(error.stack ?? "").split("\n").slice(0, 8).join("\n")}
            </pre>
          </div>
          <div className="flex shrink-0 flex-col gap-1.5">
            <Button size="sm" variant="secondary" onClick={() => this.setState({ error: null })}>
              Try again
            </Button>
            <Button size="sm" variant="ghost" onClick={() => window.location.reload()}>
              Reload app
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
