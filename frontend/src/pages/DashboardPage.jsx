/**
 * Dashboard: corpus size, pipeline health, job feed, and the server's real
 * configuration - the page you open to answer "is my index up to date, and what
 * is it configured with?".
 *
 * No charts library: the numbers are counts and percentages, and a bar made of
 * divs plus a mono digit is both clearer and ~40 kB lighter than a charting dep.
 */
import { useMemo } from "react";
import { useNavigate } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  Boxes,
  CheckCircle2,
  Database,
  Layers,
  Link2,
  RefreshCcw,
  Search,
  Sparkles,
  Timer,
  Type,
} from "lucide-react";

import { cn, duration, fullTime, hostOf, number as fmtNumber, percent, relativeTime } from "@/lib/format.js";
import { Badge, Button, StatusBadge } from "@/components/ui/Button.jsx";
import { Card, CardHeader, CardBody, EmptyState, ErrorState, Progress, SkeletonRows, StatTile } from "@/components/ui/Surfaces.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { JobProgress } from "@/components/documents/JobProgress.jsx";
import { isJobActive, useConfig, useDocumentList, useHealth, useIngestJobList, useStats } from "@/hooks/queries.js";
import { useDrawerStore, useIngestStore } from "@/store/uiStore.js";

function normaliseCheck(value) {
  if (!value || typeof value === "string") return { status: String(value ?? "unknown"), detail: null };
  if (typeof value.ok === "boolean") {
    return { status: value.ok ? "ok" : "error", detail: value.error ?? value.detail ?? value.message ?? null };
  }
  return { status: String(value.status ?? "unknown"), detail: value.detail ?? value.message ?? null };
}

/** Small labelled value used in the "how is the server configured" grid. */
function ConfigItem({ label, value, hint, mono = true }) {
  return (
    <div className="min-w-0" title={hint}>
      <dt className="text-[10.5px] font-semibold tracking-wide text-muted uppercase">{label}</dt>
      <dd className={cn("mt-0.5 truncate text-[12.5px] text-ink", mono && "font-mono")}>{value ?? "-"}</dd>
    </div>
  );
}

function Bar({ label, value, total, tone = "bg-accent" }) {
  const width = total > 0 ? (value / total) * 100 : 0;
  return (
    <li className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-[12px]">
        <span className="truncate text-ink-soft">{label}</span>
        <span className="font-mono text-muted tabular-nums">
          {fmtNumber(value)} · {percent(width, { digits: width > 0 && width < 1 ? 1 : 0 })}
        </span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
        <div className={cn("h-full rounded-full transition-[width] duration-500", tone)} style={{ width: `${Math.max(width, value ? 2 : 0)}%` }} />
      </div>
    </li>
  );
}

export function DashboardPage() {
  const navigate = useNavigate();
  const openIngest = useIngestStore((state) => state.openDialog);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);

  const stats = useStats();
  const config = useConfig();
  const health = useHealth({ refetchInterval: 20_000 });
  const jobs = useIngestJobList({ limit: 8 });
  const recent = useDocumentList({ limit: 6, sort: "newest" });

  const data = stats.data;
  const checks = health.data?.checks ?? {};
  const activeJobs = useMemo(() => (jobs.data?.items ?? []).filter((job) => isJobActive(job.status)), [jobs.data]);

  const statusEntries = useMemo(() => {
    const byStatus = data?.by_status ?? {};
    const total = Math.max(1, data?.documents ?? 1);
    return Object.entries(byStatus)
      .map(([status, count]) => ({ status, count, total }))
      .sort((a, b) => b.count - a.count);
  }, [data]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Header
        title="Dashboard"
        subtitle={data?.last_ingested_at ? `Last ingest ${relativeTime(data.last_ingested_at)}` : "Index and pipeline status"}
        actions={
          <>
            <Tooltip content="Re-fetch every panel">
              <Button
                size="md"
                variant="ghost"
                icon={<RefreshCcw className={cn("size-4", (stats.isFetching || jobs.isFetching || recent.isFetching) && "animate-spin")} />}
                onClick={() => {
                  void Promise.all([stats.refetch(), jobs.refetch(), recent.refetch(), config.refetch(), health.refetch()]);
                }}
              >
                Refresh
              </Button>
            </Tooltip>
            <Button size="md" variant="secondary" icon={<Search className="size-4" />} onClick={() => navigate("/search")}>
              Test retrieval
            </Button>
            <Button size="md" variant="primary" icon={<Sparkles className="size-4" />} onClick={() => openIngest()}>
              Add page
            </Button>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto grid w-full max-w-[1400px] gap-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6">
            <StatTile label="Documents" value={fmtNumber(data?.documents)} hint="Pages, notes and pasted HTML" icon={<Boxes className="size-4" aria-hidden />} />
            <StatTile
              label="Chunks"
              value={fmtNumber(data?.chunks)}
              hint={`${fmtNumber(data?.chunks_embedded ?? 0)} embedded, ${fmtNumber(data?.unembedded_chunks ?? 0)} waiting`}
              icon={<Layers className="size-4" aria-hidden />}
            />
            <StatTile label="Words" value={fmtNumber(data?.words_total)} hint="After boilerplate removal" icon={<Type className="size-4" aria-hidden />} />
            <StatTile
              label="~Tokens / chunk"
              value={data?.avg_chunk_tokens ? Math.round(data.avg_chunk_tokens) : "-"}
              hint="Average chunk size as the backend estimates it"
            />
            <StatTile
              label="Failed jobs"
              value={fmtNumber(data?.jobs_failed)}
              tone={data?.jobs_failed ? "danger" : "ok"}
              hint={`${fmtNumber(data?.jobs_total)} jobs in total`}
              icon={<AlertTriangle className="size-4" aria-hidden />}
            />
            <StatTile
              label="Embedding"
              value={data?.embedding_dimension ? `${data.embedding_dimension}d` : "-"}
              hint={`${data?.embedding_model ?? "unknown model"} via ${config.data?.embeddings?.provider ?? "?"}`}
              tone={health.data?.checks?.embeddings?.status === "ok" ? "ok" : "neutral"}
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {/* Pipeline health */}
            <Card>
              <CardHeader
                title="Pipeline health"
                subtitle={health.data ? `${health.data.app_name ?? "backend"} v${health.data.version} · ${health.data.environment}` : "checking..."}
                icon={<Activity className="size-4" aria-hidden />}
                actions={
                  <Button size="sm" variant="ghost" onClick={() => health.refetch()} loading={health.isFetching}>
                    Check
                  </Button>
                }
              />
              <CardBody className="space-y-2.5">
                {health.isPending ? (
                  <SkeletonRows rows={3} />
                ) : health.isError ? (
                  <ErrorState title="Backend unreachable" error={health.error?.message} onRetry={health.refetch} />
                ) : (
                  <>
                    {Object.entries(checks).map(([key, value]) => {
                      const check = normaliseCheck(value);
                      const ok = check.status === "ok";
                      const Icon = key === "database" ? Database : key === "embeddings" ? Sparkles : Activity;
                      return (
                        <div key={key} className="flex items-start gap-2.5">
                          <span
                            className={cn(
                              "mt-0.5 grid size-6 shrink-0 place-items-center rounded-lg border",
                              ok ? "border-[color:color-mix(in_oklab,var(--ok)_35%,transparent)] text-[color:var(--ok)]" : "border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] text-[color:var(--danger)]",
                            )}
                          >
                            <Icon className="size-3.5" aria-hidden />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="flex items-center gap-2 text-[13px] font-medium capitalize">
                              {key.replace(/_/g, " ")}
                              <StatusBadge status={check.status ?? "unknown"} />
                            </p>
                            {check.detail || check.model ? (
                              <p className="mt-0.5 truncate font-mono text-[11px] text-muted">{check.detail ?? check.model}</p>
                            ) : null}
                          </div>
                        </div>
                      );
                    })}
                    <div className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-muted">
                      <Badge tone="neutral">llm {config.data?.llm?.model ?? "-"}</Badge>
                      <Badge tone={config.data?.llm?.api_key_configured ? "ok" : "warn"}>
                        {config.data?.llm?.api_key_configured ? "API key set" : "no API key"}
                      </Badge>
                      <Badge tone={config.data?.embeddings?.api_key_configured ? "ok" : "warn"}>embeddings {config.data?.embeddings?.provider}</Badge>
                      <span className="ms-auto">checked {fullTime(health.data?.time)}</span>
                    </div>
                  </>
                )}
              </CardBody>
            </Card>

            {/* Jobs */}
            <Card className="lg:col-span-2">
              <CardHeader
                title={activeJobs.length ? `${activeJobs.length} job(s) running` : "Recent ingestion jobs"}
                subtitle="Cleaning, chunking and embedding happen in the background; each row shows the live counter."
                icon={<Timer className="size-4" aria-hidden />}
                actions={
                  <Button size="sm" variant="ghost" onClick={() => jobs.refetch()} loading={jobs.isFetching}>
                    Refresh
                  </Button>
                }
              />
              <CardBody className="space-y-2.5">
                {jobs.isLoading ? (
                  <SkeletonRows rows={3} />
                ) : jobs.error ? (
                  <ErrorState title="Job feed unavailable" error={jobs.error?.message} onRetry={jobs.refetch} />
                ) : !jobs.data?.items?.length ? (
                  <EmptyState
                    icon={Boxes}
                    title="No ingestion jobs yet"
                    description="Save a page from the extension, or paste a URL - the job appears here while its chunks are embedded."
                    action={
                      <Button size="sm" variant="primary" onClick={() => openIngest()}>
                        Add a page
                      </Button>
                    }
                  />
                ) : (
                  <ul className="space-y-2.5">
                    {jobs.data.items.map((job) => (
                      <li key={job.id} className="rounded-xl border border-line bg-surface-2/40 p-2.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => job.document_id && openAtChunk(job.document_id, 0)}
                            className="min-w-0 flex-1 truncate text-left text-[13px] font-medium hover:text-[color:var(--brand)]"
                            title={job.document_id}
                          >
                            {job.title ?? hostOf(job.url) ?? job.document_id?.slice(0, 8) ?? "document"}
                          </button>
                          <span className="font-mono text-[11px] text-muted">{job.duration_ms ? duration(job.duration_ms) : "..."}</span>
                          {job.options?.chunker ? <Badge tone="neutral">{job.options.chunker}</Badge> : null}
                          {job.options?.embedding_model ? <Badge tone="neutral">{job.options.embedding_model}</Badge> : null}
                        </div>
                        <JobProgress job={job} className="mt-1.5" />
                        {job.error_message ? (
                          <div className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-[color:var(--danger-soft)] px-2 py-1.5">
                            <AlertTriangle className="mt-0.5 size-3 shrink-0 text-[color:var(--danger)]" aria-hidden />
                            <p className="min-w-0 flex-1 font-mono text-[11px] leading-snug break-words text-ink-soft">{job.error_message}</p>
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </CardBody>
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {/* Corpus mix */}
            <Card>
              <CardHeader title="Corpus by status" subtitle="Where the index stands right now" icon={<CheckCircle2 className="size-4" aria-hidden />} />
              <CardBody>
                {statusEntries.length ? (
                  <ul className="space-y-2.5">
                    {statusEntries.map(({ status, count, total }) => (
                      <Bar
                        key={status}
                        label={status}
                        value={count}
                        total={total}
                        tone={status === "failed" ? "bg-[color:var(--danger)]" : status === "pending" || status === "processing" ? "bg-[color:var(--warn)]" : "bg-[color:var(--ok)]"}
                      />
                    ))}
                    {(data?.unembedded_chunks ?? 0) > 0 ? (
                      <Bar label="chunks awaiting embedding" value={data.unembedded_chunks} total={data.chunks} tone="bg-[color:var(--warn)]" />
                    ) : null}
                  </ul>
                ) : (
                  <p className="py-2 text-[12.5px] text-muted">Nothing indexed yet.</p>
                )}
                <div className="mt-3 flex items-center gap-2 border-t border-line pt-2.5">
                  <Progress value={data?.chunks ? (data.chunks_embedded / data.chunks) * 100 : 100} tone="ok" className="flex-1" />
                  <span className="font-mono text-[11px] text-muted">{percent(data?.chunks ? data.chunks_embedded / data.chunks : 1)}</span>
                </div>
              </CardBody>
            </Card>

            {/* Server truth */}
            <Card className="lg:col-span-2">
              <CardHeader
                title="Server configuration"
                subtitle="Live from GET /api/config. Env-driven values are edited in .env, not here; per-question overrides live in Chat → retrieval settings."
                icon={<Link2 className="size-4" aria-hidden />}
                actions={
                  <Tooltip content="Config is re-read when the backend restarts">
                    <Button size="sm" variant="ghost" onClick={() => config.refetch()} loading={config.isFetching}>
                      Reload
                    </Button>
                  </Tooltip>
                }
              />
              <CardBody className="space-y-4">
                <div>
                  <h3 className="mb-2 text-[11px] font-semibold tracking-wide text-muted uppercase">Chunking</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-4">
                    <ConfigItem label="Chunk size" value={`${config.data?.chunking?.chunk_size_words ?? "-"} words`} hint="CHUNK_SIZE_WORDS" />
                    <ConfigItem label="Overlap" value={`${config.data?.chunking?.chunk_overlap_words ?? "-"} words`} hint="CHUNK_OVERLAP_WORDS" />
                    <ConfigItem label="Max chars" value={fmtNumber(config.data?.chunking?.chunk_max_chars)} hint="CHUNK_MAX_CHARS" />
                    <ConfigItem label="Context budget" value={fmtNumber(config.data?.retrieval?.context_token_budget)} hint="CONTEXT_TOKEN_BUDGET" />
                  </dl>
                </div>
                <div>
                  <h3 className="mb-2 text-[11px] font-semibold tracking-wide text-muted uppercase">Retrieval</h3>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-4">
                    <ConfigItem label="top_k" value={config.data?.retrieval?.top_k} />
                    <ConfigItem label="candidate_k" value={config.data?.retrieval?.candidate_k} />
                    <ConfigItem label="min similarity" value={config.data?.retrieval?.min_similarity} />
                    <ConfigItem label="chunks / doc" value={config.data?.retrieval?.max_chunks_per_document} />
                    <ConfigItem
                      label="hybrid"
                      value={config.data?.retrieval?.hybrid_enabled ? "on" : "off"}
                      hint="pgvector + Postgres full-text, fused with reciprocal rank fusion"
                    />
                    <ConfigItem label="re-rank" value={config.data?.retrieval?.rerank_enabled ? "on" : "off"} />
                    <ConfigItem label="rewrite" value={config.data?.retrieval?.query_rewrite_enabled ? "on" : "off"} />
                    <ConfigItem label="dimension" value={config.data?.embeddings?.dimension} hint="EMBEDDING_DIMENSION - changing it requires re-embedding" />
                  </dl>
                </div>
                <div>
                  <h3 className="mb-2 text-[11px] font-semibold tracking-wide text-muted uppercase">Limits & features</h3>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge tone="neutral">html ≤ {fmtNumber(config.data?.limits?.max_html_chars)} chars</Badge>
                    <Badge tone="neutral">message ≤ {fmtNumber(config.data?.limits?.max_message_chars)} chars</Badge>
                    <Badge tone="neutral">≤ {config.data?.limits?.max_tags ?? 12} tags</Badge>
                    {Object.entries(config.data?.features ?? {}).map(([name, enabled]) => (
                      <Badge key={name} tone={enabled ? "ok" : "neutral"}>
                        {enabled ? "✓" : "✗"} {name.replace(/_/g, " ")}
                      </Badge>
                    ))}
                  </div>
                </div>
                {config.error ? <p className="text-[12px] text-[color:var(--danger)]">{config.error?.message}</p> : null}
              </CardBody>
            </Card>
          </div>

          <Card>
            <CardHeader
              title="Recently saved"
              subtitle="Newest first - click to inspect chunks and embedding state"
              icon={<Boxes className="size-4" aria-hidden />}
              actions={
                <Button size="sm" variant="ghost" onClick={() => navigate("/library")} icon={<ArrowRight className="size-3.5" />}>
                  Open library
                </Button>
              }
            />
            <CardBody>
              {recent.isLoading ? (
                <SkeletonRows rows={3} />
              ) : !recent.data?.items?.length ? (
                <EmptyState
                  icon={Boxes}
                  title="Nothing saved yet"
                  description="Add a page and it will show up here, indexed and citable."
                  action={
                    <Button size="sm" variant="primary" onClick={() => openIngest()}>
                      Add your first page
                    </Button>
                  }
                />
              ) : (
                <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
                  {recent.data.items.map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => openAtChunk(item.id, 0)}
                        className="h-full w-full rounded-xl border border-line bg-surface-2/40 p-2.5 text-left transition-colors hover:border-line-strong hover:bg-surface-2"
                      >
                        <p className="line-clamp-2 text-[13px] leading-snug font-medium">{item.title}</p>
                        <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
                          <span className="font-mono">{hostOf(item.url)}</span>
                          <span className="font-mono">{fmtNumber(item.chunk_count)} chunks</span>
                          <StatusBadge status={item.job?.status ?? item.ingestion_status} />
                          <span>{relativeTime(item.created_at)}</span>
                        </p>
                      </button>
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

export default DashboardPage;
