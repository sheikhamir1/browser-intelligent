/**
 * System status page (U-OPS-01/02).
 *
 * One screen that answers "is everything healthy, what space are we
 * searching, and what changed recently?": the health probe's component
 * checks, corpus counters, the active vector space, and the durable audit
 * feed (deletes/restores/re-indexes/imports from /api/audit).
 */
import { useState } from "react";
import { Activity, Bookmark, Boxes, Database, HelpCircle, Layers, MessageSquare, RefreshCw, Trash2, Upload, Zap } from "lucide-react";

import { number as fmtNumber, relativeTime } from "@/lib/format.js";
import { cn } from "@/lib/format.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader, EmptyState, ErrorState, SkeletonRows, StatTile } from "@/components/ui/Surfaces.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { Term } from "@/components/common/Term.jsx";
import { errorMessage, useActivity, useConfig, useDocumentSummary, useHealth } from "@/hooks/queries.js";

function CheckRow({ label, check, meta }) {
  const ok = check?.ok === true;
  return (
    <li className="flex items-center gap-2.5 rounded-lg border border-line bg-surface-2 px-3 py-2">
      <span className={ok ? "size-2 shrink-0 rounded-full bg-accent" : "size-2 shrink-0 rounded-full bg-[color:var(--danger)]"} aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] font-medium text-ink">{label}</span>
        <span className="block truncate text-[11.5px] text-muted">{meta || check?.detail || (ok ? "OK" : "Not reachable")}</span>
      </span>
      <Badge tone={ok ? "ok" : "danger"}>{ok ? "ready" : "issue"}</Badge>
    </li>
  );
}

const ACTION_LABELS = {
  "document.soft_delete": "Moved to Trash",
  "document.delete_permanent": "Deleted permanently",
  "document.restore": "Restored",
  "document.reindex": "Re-indexed",
  "document.import": "Imported",
  "documents.delete_all": "Delete-all",
  "corpus.reindex": "Corpus re-index",
};

function actionLabel(action) {
  return ACTION_LABELS[action] ?? action.replaceAll(".", " ").replace(/^\w/, (c) => c.toUpperCase());
}

const KIND_META = {
  save: { label: "Saves", icon: Bookmark },
  import: { label: "Imports", icon: Upload },
  question: { label: "Questions", icon: HelpCircle },
  answer: { label: "Answers", icon: MessageSquare },
  job: { label: "Jobs", icon: Zap },
  action: { label: "Actions", icon: Activity },
};

export function StatusPage() {
  const health = useHealth();
  const config = useConfig().data;
  const summary = useDocumentSummary();
  const [kind, setKind] = useState(null);
  const activity = useActivity(kind);

  const checks = health.data?.checks ?? {};
  const embedding = checks.embeddings ?? {};
  const vectorSpace = config?.providers?.vector_space ?? config?.vector_space ?? "—";
  const trashed = summary.data?.trashed ?? 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header
        title="System status"
        subtitle="Backend health, corpus counters, the active vector space, and what changed recently"
        actions={
          <Button
            size="sm"
            variant="secondary"
            icon={<RefreshCw className="size-3.5" aria-hidden />}
            onClick={() => {
              void health.refetch();
              void activity.refetch();
            }}
          >
            Refresh
          </Button>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto w-full max-w-[1100px] space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <StatTile label="Documents" value={fmtNumber(summary.data?.documents)} hint="live pages (Trash excluded)" icon={<Boxes className="size-4" aria-hidden />} />
            <StatTile label="Chunks" value={fmtNumber(summary.data?.chunks)} hint={`${fmtNumber(summary.data?.chunks_embedded ?? 0)} embedded`} icon={<Layers className="size-4" aria-hidden />} />
            <StatTile label="In Trash" value={fmtNumber(trashed)} hint="soft-deleted, restorable" icon={<Trash2 className="size-4" aria-hidden />} />
            <StatTile label="Failed jobs" value={fmtNumber(summary.data?.jobs_failed)} hint="ingestion failures recorded" tone={summary.data?.jobs_failed ? "danger" : "neutral"} />
          </div>

          <div className="grid items-start gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader
                icon={<Activity className="size-4" aria-hidden />}
                title="Backend health"
                subtitle="Live probe of each dependency (same checks as /api/health)"
              />
              <CardBody>
                {health.isLoading ? (
                  <SkeletonRows rows={3} />
                ) : health.isError ? (
                  <ErrorState title="Could not reach the backend" error={errorMessage(health.error)} onRetry={() => health.refetch()} />
                ) : (
                  <ul className="space-y-1.5">
                    <CheckRow
                      label="Database"
                      check={checks.database}
                      meta={
                        checks.database
                          ? `pgvector ${checks.database.pgvector ?? "?"} · ${fmtNumber(checks.database.documents)} documents · ${fmtNumber(checks.database.chunks)} chunks (${fmtNumber(checks.database.embedded_chunks)} embedded)`
                          : undefined
                      }
                    />
                    <CheckRow
                      label="Embeddings"
                      check={embedding}
                      meta={
                        embedding.model
                          ? `${embedding.provider ?? "?"} · ${embedding.model} @ ${embedding.dimension ?? "?"}d${embedding.latency_ms != null ? ` · ${Math.round(embedding.latency_ms)}ms` : ""}`
                          : undefined
                      }
                    />
                    <CheckRow
                      label="Chat model"
                      check={checks.llm}
                      meta={checks.llm?.model ? `${checks.llm.model} — ${checks.llm.detail ?? ""}` : undefined}
                    />
                  </ul>
                )}
              </CardBody>
            </Card>

            <Card>
              <CardHeader
                icon={<Database className="size-4" aria-hidden />}
                title="Vector space"
                subtitle="The embedding identity every stored vector belongs to"
              />
              <CardBody>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5">
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase"><Term term="vectorSpace">Active space</Term></dt>
                    <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink" title={vectorSpace}>{vectorSpace}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Embedding provider</dt>
                    <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink">
                      {config?.providers?.embedding?.provider ?? embedding.provider ?? "—"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase"><Term term="reranker">Reranking</Term></dt>
                    <dd className="mt-0.5 text-[12.5px] text-ink">{config?.retrieval?.rerank_enabled ? "on" : "off"}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Backend version</dt>
                    <dd className="mt-0.5 font-mono text-[12.5px] text-ink">{health.data?.version ?? "—"}</dd>
                  </div>
                </dl>
              </CardBody>
            </Card>
          </div>

          <Card>
            <CardHeader
              icon={<Activity className="size-4" aria-hidden />}
              title="Activity"
              subtitle="Saves, imports, questions, answers, embedding jobs and corpus actions — one timeline, newest first"
              actions={
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter activity by kind">
                  <button
                    type="button"
                    onClick={() => setKind(null)}
                    aria-pressed={kind === null}
                    className={cn(
                      "rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                      kind === null ? "border-[color:var(--brand)] bg-[color:var(--accent-soft)] text-ink" : "border-line text-muted hover:text-ink",
                    )}
                  >
                    All
                  </button>
                  {Object.entries(KIND_META).map(([value, meta]) => {
                    const Icon = meta.icon;
                    return (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setKind(kind === value ? null : value)}
                        aria-pressed={kind === value}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                          kind === value ? "border-[color:var(--brand)] bg-[color:var(--accent-soft)] text-ink" : "border-line text-muted hover:text-ink",
                        )}
                      >
                        <Icon className="size-3" aria-hidden /> {meta.label}
                      </button>
                    );
                  })}
                </div>
              }
            />
            <CardBody>
              {activity.isLoading ? (
                <SkeletonRows rows={4} />
              ) : activity.isError ? (
                <ErrorState title="Could not load activity" error={errorMessage(activity.error)} onRetry={() => activity.refetch()} />
              ) : !activity.data?.items?.length ? (
                <EmptyState
                  icon={Activity}
                  title="No activity recorded yet"
                  description={
                    kind
                      ? `No ${KIND_META[kind]?.label.toLowerCase() ?? kind} yet. Saves, questions and answers will appear here as you use the app.`
                      : "Save a page, ask a question, or import a file and it will appear here."
                  }
                />
              ) : (
                <ul className="divide-y divide-line">
                  {activity.data.items.map((row) => {
                    const meta = KIND_META[row.kind] ?? KIND_META.action;
                    const Icon = meta.icon;
                    const detail = row.kind === "action" ? actionLabel(row.detail) : row.detail;
                    return (
                      <li key={row.id} className="flex items-center gap-2.5 py-2 text-[12.5px]">
                        <span className="grid size-6 shrink-0 place-items-center rounded-lg border border-line bg-surface-2 text-muted">
                          <Icon className="size-3.5" aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium text-ink" title={row.title}>{row.title}</span>
                          {detail ? <span className="block truncate text-[11px] text-muted">{detail}</span> : null}
                        </span>
                        <span className="shrink-0 text-muted">{relativeTime(row.at)}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardBody>
          </Card>
        </div>
      </div>
    </div>
  );
}

export default StatusPage;
