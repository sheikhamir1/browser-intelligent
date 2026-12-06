/**
 * System status page (U-OPS-01/02).
 *
 * One screen that answers "is everything healthy, what space are we
 * searching, and what changed recently?": the health probe's component
 * checks, corpus counters, the active vector space, and the durable audit
 * feed (deletes/restores/re-indexes/imports from /api/audit).
 */
import { useQuery } from "@tanstack/react-query";
import { Activity, Boxes, Database, Layers, RefreshCw, Trash2 } from "lucide-react";

import { number as fmtNumber, relativeTime } from "@/lib/format.js";
import { auditApi } from "@/lib/api.js";
import { Badge, Button } from "@/components/ui/Button.jsx";
import { Card, CardBody, CardHeader, EmptyState, ErrorState, SkeletonRows, StatTile } from "@/components/ui/Surfaces.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { errorMessage, useConfig, useDocumentSummary, useHealth } from "@/hooks/queries.js";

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

export function StatusPage() {
  const health = useHealth();
  const config = useConfig().data;
  const summary = useDocumentSummary();
  const audit = useQuery({ queryKey: ["audit"], queryFn: () => auditApi.list({ limit: 25 }) });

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
              void audit.refetch();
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
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Active space</dt>
                    <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink" title={vectorSpace}>{vectorSpace}</dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Embedding provider</dt>
                    <dd className="mt-0.5 truncate font-mono text-[12.5px] text-ink">
                      {config?.providers?.embedding?.provider ?? embedding.provider ?? "—"}
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">Reranking</dt>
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
              title="Recent actions"
              subtitle="Deletes, restores, re-indexes and imports — newest first (audit feed)"
            />
            <CardBody>
              {audit.isLoading ? (
                <SkeletonRows rows={4} />
              ) : audit.isError ? (
                <ErrorState title="Could not load recent actions" error={errorMessage(audit.error)} onRetry={() => audit.refetch()} />
              ) : !audit.data?.items?.length ? (
                <EmptyState
                  icon={Activity}
                  title="No actions recorded yet"
                  description="Deletes, restores, re-indexes and imports will appear here."
                />
              ) : (
                <ul className="divide-y divide-line">
                  {audit.data.items.map((row) => (
                    <li key={row.id} className="flex items-center gap-2.5 py-2 text-[12.5px]">
                      <span className="font-medium text-ink">{actionLabel(row.action)}</span>
                      {row.target_id && row.target_type === "document" ? (
                        <span className="truncate font-mono text-[11px] text-muted">{String(row.target_id).slice(0, 8)}…</span>
                      ) : null}
                      <span className="ms-auto shrink-0 text-muted">{relativeTime(row.created_at)}</span>
                    </li>
                  ))}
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
