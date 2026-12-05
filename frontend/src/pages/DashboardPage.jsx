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
  Gauge,
  Layers,
  Link2,
  RefreshCcw,
  Search,
  Sparkles,
  Timer,
  Type,
  Zap,
} from "lucide-react";

import { cn, duration, fullTime, hostOf, number as fmtNumber, percent, relativeTime } from "@/lib/format.js";
import { Badge, Button, StatusBadge } from "@/components/ui/Button.jsx";
import { Card, CardHeader, CardBody, EmptyState, ErrorState, Progress, SkeletonRows, StatTile } from "@/components/ui/Surfaces.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { isJobActive, useConfig, useDocumentList, useHealth, useIngestJobList, useStats } from "@/hooks/queries.js";
import { useDrawerStore, useIngestStore } from "@/store/uiStore.js";

function normaliseCheck(value) {
  if (!value || typeof value === "string") return { status: String(value ?? "unknown"), detail: null };
  if (typeof value.ok === "boolean") {
    return { status: value.ok ? "ok" : "error", detail: value.error ?? value.detail ?? value.message ?? null };
  }
  return { status: String(value.status ?? "unknown"), detail: value.detail ?? value.message ?? null };
}

/**
 * One health check as a compact row: icon, name, status, latency.
 *
 * The detail line is the useful part when a check is *slow* rather than broken,
 * so it stays visible instead of being hidden in a tooltip - but it is clamped to
 * one line, because these strings come from a provider and can be long.
 */
/**
 * Human labels for check keys. CSS `capitalize` turns "llm" into "Llm", which
 * looks like a typo for an acronym - so the few acronym keys are spelled here.
 */
const CHECK_LABELS = { database: "Database", embeddings: "Embeddings", llm: "LLM" };

function HealthRow({ name, value }) {
  const check = normaliseCheck(value);
  const ok = check.status === "ok";
  const Icon = name === "database" ? Database : name === "embeddings" ? Sparkles : Activity;
  const latency = Number(value?.latency_ms);

  return (
    <div className="flex items-center gap-2.5 py-1.5">
      <span
        className={cn(
          "grid size-7 shrink-0 place-items-center rounded-lg border",
          ok
            ? "border-[color:color-mix(in_oklab,var(--ok)_30%,transparent)] bg-[color:color-mix(in_oklab,var(--ok)_8%,transparent)] text-[color:var(--ok)]"
            : "border-[color:color-mix(in_oklab,var(--danger)_30%,transparent)] bg-[color:var(--danger-soft)] text-[color:var(--danger)]",
        )}
      >
        <Icon className="size-3.5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-[12.5px] font-medium">
          {CHECK_LABELS[name] ?? name.replace(/_/g, " ")}
          <StatusBadge status={check.status ?? "unknown"} />
        </p>
        {check.detail ? (
          <p className="truncate text-[10.5px] leading-relaxed text-muted" title={check.detail}>
            {check.detail}
          </p>
        ) : null}
      </div>
      {Number.isFinite(latency) ? (
        <span className="shrink-0 font-mono text-[10.5px] text-muted tabular-nums">{latency < 1 ? "<1" : Math.round(latency)} ms</span>
      ) : null}
    </div>
  );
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

/**
 * One row in the job feed.
 *
 * The old row was a bordered card per job with a full-width progress bar, which
 * turned a list of eight finished jobs into eight identical green bars - the one
 * thing the eye can already infer ("everything is done"). A finished job needs
 * its title, its chunk count and its duration, and nothing else; the bar is only
 * worth its space while the job is actually running. So the bar is rendered only
 * when there is progress to show, and finished rows collapse to a single line
 * with a green check.
 */
function JobRow({ job, onOpen }) {
  const active = isJobActive(job.status);
  const failed = String(job.status).toLowerCase() === "failed";
  const title = job.title || hostOf(job.url) || job.document_id?.slice(0, 8) || "document";
  const host = hostOf(job.url, null);

  return (
    <li className={cn("group rounded-lg px-2.5 py-2 transition-colors", active || failed ? "bg-surface-2/60" : "hover:bg-surface-2/50")}>
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "grid size-5 shrink-0 place-items-center rounded-full",
            failed
              ? "bg-[color:var(--danger-soft)] text-[color:var(--danger)]"
              : active
                ? "bg-[color:var(--warn-soft)] text-[color:var(--warn)]"
                : "bg-[color:color-mix(in_oklab,var(--ok)_14%,transparent)] text-[color:var(--ok)]",
          )}
        >
          {failed ? <AlertTriangle className="size-3" aria-hidden /> : active ? <Timer className="size-3 animate-pulse" aria-hidden /> : <CheckCircle2 className="size-3" aria-hidden />}
        </span>

        <button
          type="button"
          onClick={onOpen}
          disabled={!job.document_id}
          className="min-w-0 flex-1 truncate text-left text-[12.5px] font-medium text-ink transition-colors hover:text-[color:var(--brand)] disabled:hover:text-ink"
          title={job.title || job.url || job.document_id}
        >
          {title}
        </button>

        {host ? <span className="hidden shrink-0 font-mono text-[10.5px] text-muted sm:inline">{host}</span> : null}
        <span className="shrink-0 font-mono text-[10.5px] text-muted tabular-nums">
          {job.total_chunks ? `${fmtNumber(job.embedded_chunks ?? 0)}/${fmtNumber(job.total_chunks)}` : "-"}
        </span>
        <span className="w-14 shrink-0 text-right font-mono text-[10.5px] text-muted tabular-nums">
          {job.duration_ms ? duration(job.duration_ms) : active ? "running" : "-"}
        </span>
      </div>

      {/* The bar only earns its space while the job is incomplete. */}
      {active ? <Progress value={job.percent} tone="brand" className="mt-1.5 ms-7" label={`Embedding progress ${Math.round(job.percent ?? 0)}%`} /> : null}

      {failed && job.error_message ? (
        <p className="mt-1 ms-7 line-clamp-2 font-mono text-[10.5px] leading-snug break-words text-[color:var(--danger)]" title={job.error_message}>
          {job.error_message}
        </p>
      ) : null}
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
  const jobs = useIngestJobList({ limit: 6 });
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
                size="sm"
                variant="ghost"
                icon={<RefreshCcw className={cn("size-3.5", (stats.isFetching || jobs.isFetching || recent.isFetching) && "animate-spin")} />}
                onClick={() => {
                  void Promise.all([stats.refetch(), jobs.refetch(), recent.refetch(), config.refetch(), health.refetch()]);
                }}
              >
                Refresh
              </Button>
            </Tooltip>
            <Button size="sm" variant="secondary" icon={<Search className="size-3.5" />} onClick={() => navigate("/search")}>
              Test retrieval
            </Button>
          </>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto grid w-full max-w-[1400px] gap-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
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
              icon={<Gauge className="size-4" aria-hidden />}
            />
            <StatTile
              label="Failed jobs"
              value={fmtNumber(data?.jobs_failed)}
              tone={data?.jobs_failed ? "danger" : "ok"}
              hint={`${fmtNumber(data?.jobs_total)} jobs in total`}
              icon={<AlertTriangle className="size-4" aria-hidden />}
            />
            <StatTile
              label="Indexed"
              value={data?.chunks ? percent(data.chunks_embedded / data.chunks) : "-"}
              hint={`${fmtNumber(data?.chunks_embedded)} of ${fmtNumber(data?.chunks)} chunks carry a vector`}
              tone={data?.chunks && data.chunks_embedded === data.chunks ? "ok" : "warn"}
              icon={<Zap className="size-4" aria-hidden />}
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
              <CardBody className="p-3">
                {health.isPending ? (
                  <SkeletonRows rows={3} />
                ) : health.isError ? (
                  <ErrorState title="Backend unreachable" error={health.error?.message} onRetry={health.refetch} />
                ) : (
                  <>
                    <div className="divide-y divide-line/60">
                      {Object.entries(checks).map(([key, value]) => (
                        <HealthRow key={key} name={key} value={value} />
                      ))}
                    </div>

                    {/* Runtime facts the checks already returned. Without these the
                        card was three rows stretched to match the job feed, leaving a
                        third of it empty. */}
                    <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-line pt-2.5">
                      <div>
                        <dt className="eyebrow">pgvector</dt>
                        <dd className="mt-0.5 font-mono text-[12px] text-ink">{checks.database?.pgvector ?? "-"}</dd>
                      </div>
                      <div>
                        <dt className="eyebrow">Vector dim</dt>
                        <dd className="mt-0.5 font-mono text-[12px] text-ink">{checks.embeddings?.dimension ?? data?.embedding_dimension ?? "-"}</dd>
                      </div>
                      <div>
                        <dt className="eyebrow">Embed model</dt>
                        <dd className="mt-0.5 truncate font-mono text-[12px] text-ink" title={checks.embeddings?.model}>
                          {checks.embeddings?.model ?? data?.embedding_model ?? "-"}
                        </dd>
                      </div>
                      <div>
                        <dt className="eyebrow">Chat model</dt>
                        <dd className="mt-0.5 truncate font-mono text-[12px] text-ink" title={checks.llm?.model}>
                          {checks.llm?.model ?? config.data?.llm?.model ?? "-"}
                        </dd>
                      </div>
                    </dl>

                    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line pt-2.5">
                      <Badge tone={config.data?.llm?.api_key_configured ? "ok" : "warn"}>
                        {config.data?.llm?.api_key_configured ? "key set" : "no key"}
                      </Badge>
                      <Badge tone="neutral">{config.data?.embeddings?.provider ?? "-"}</Badge>
                      <span className="ms-auto font-mono text-[10px] text-muted">checked {fullTime(health.data?.time)}</span>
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
              <CardBody className="space-y-1 p-2">
                {jobs.isLoading ? (
                  <SkeletonRows rows={4} />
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
                  <ul className="divide-y divide-line/60">
                    {jobs.data.items.map((job) => (
                      <JobRow key={job.id} job={job} onOpen={() => job.document_id && openAtChunk(job.document_id, 0)} />
                    ))}
                  </ul>
                )}
              </CardBody>
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-3">
            {/* Corpus mix */}
            <Card className="flex flex-col">
              <CardHeader title="Corpus by status" subtitle="Where the index stands right now" icon={<CheckCircle2 className="size-4" aria-hidden />} />
              <CardBody className="flex flex-1 flex-col justify-between p-3">
                {statusEntries.length ? (
                  <div>
                    {/* One stacked bar reads the whole mix at a glance; the list
                        below gives the exact numbers. Previously this card held a
                        single full-width bar and a duplicate percentage, so it sat
                        half empty beside the tall configuration card. */}
                    <div className="flex h-2 w-full overflow-hidden rounded-full bg-surface-3">
                      {statusEntries.map(({ status, count, total }) => (
                        <div
                          key={status}
                          className={cn(
                            "h-full transition-[width] duration-500",
                            status === "failed" ? "bg-[color:var(--danger)]" : status === "pending" || status === "processing" ? "bg-[color:var(--warn)]" : "bg-[color:var(--ok)]",
                          )}
                          style={{ width: `${Math.max((count / total) * 100, 1)}%` }}
                          title={`${status}: ${fmtNumber(count)}`}
                        />
                      ))}
                    </div>

                    <ul className="mt-3 space-y-2">
                      {statusEntries.map(({ status, count, total }) => (
                        <li key={status} className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={cn(
                                "size-2 shrink-0 rounded-full",
                                status === "failed" ? "bg-[color:var(--danger)]" : status === "pending" || status === "processing" ? "bg-[color:var(--warn)]" : "bg-[color:var(--ok)]",
                              )}
                            />
                            <span className="truncate text-ink-soft capitalize">{status}</span>
                          </span>
                          <span className="shrink-0 font-mono text-muted tabular-nums">
                            {fmtNumber(count)}
                            {" · "}
                            {percent(count / total, { digits: count / total > 0 && count / total < 0.01 ? 1 : 0, scale: true })}
                          </span>
                        </li>
                      ))}
                      {(data?.unembedded_chunks ?? 0) > 0 ? (
                        <li className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="size-2 shrink-0 rounded-full bg-[color:var(--warn)]" />
                            <span className="truncate text-ink-soft">awaiting embedding</span>
                          </span>
                          <span className="shrink-0 font-mono text-muted tabular-nums">{fmtNumber(data.unembedded_chunks)} chunks</span>
                        </li>
                      ) : null}
                    </ul>
                  </div>
                ) : (
                  <p className="py-2 text-[12.5px] text-muted">Nothing indexed yet.</p>
                )}

                {/* Derived figures that were not shown anywhere: they answer "how
                    dense is a page" and "how many vectors per document", which is
                    what you actually check after a re-index. */}
                <dl className="grid grid-cols-3 gap-x-3 gap-y-2.5 border-t border-line pt-2.5">
                  <div>
                    <dt className="eyebrow">Chunks / doc</dt>
                    <dd className="mt-0.5 font-mono text-[13px] text-ink tabular-nums">
                      {data?.documents ? (data.chunks / data.documents).toFixed(1) : "-"}
                    </dd>
                  </div>
                  <div>
                    <dt className="eyebrow">Avg tokens</dt>
                    <dd className="mt-0.5 font-mono text-[13px] text-ink tabular-nums">
                      {data?.avg_chunk_tokens ? Math.round(data.avg_chunk_tokens) : "-"}
                    </dd>
                  </div>
                  <div>
                    <dt className="eyebrow">Coverage</dt>
                    <dd className="mt-0.5 font-mono text-[13px] text-ink tabular-nums">
                      {percent(data?.chunks ? data.chunks_embedded / data.chunks : 1)}
                    </dd>
                  </div>
                  <div>
                    <dt className="eyebrow">Vectors</dt>
                    <dd className="mt-0.5 font-mono text-[13px] text-ink tabular-nums">{fmtNumber(data?.chunks_embedded)}</dd>
                  </div>
                  <div>
                    <dt className="eyebrow">Jobs</dt>
                    <dd className="mt-0.5 font-mono text-[13px] text-ink tabular-nums">{fmtNumber(data?.jobs_total)}</dd>
                  </div>
                  <div>
                    <dt className="eyebrow">Last ingest</dt>
                    <dd className="mt-0.5 truncate font-mono text-[13px] text-ink">{relativeTime(data?.last_ingested_at)}</dd>
                  </div>
                </dl>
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
                    {/* `/api/config` does not carry the dimension; the live health
                        check reports the dimension actually returned by the
                        provider, which is the more trustworthy number anyway. */}
                    <ConfigItem
                      label="dimension"
                      value={checks.embeddings?.dimension ?? data?.embedding_dimension ?? "-"}
                      hint="EMBEDDING_DIMENSION - changing it requires re-embedding"
                    />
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
