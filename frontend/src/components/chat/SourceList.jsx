/**
 * Citation rail / inline source list ("SourceList" in the project spec).
 *
 * One component, two layouts:
 *   - `variant="rail"`  - the sticky right column in chat; numbered cards.
 *   - `variant="inline"` - collapsed under an answer, on narrow screens.
 *
 * Each card carries everything needed to *verify* a claim: the passage text the
 * model was given, the heading path it sat under, and how strongly it matched
 * (vector similarity and, in hybrid mode, the keyword arm) - which is what turns
 * "why did it say that?" into a 5-second check.
 */
import { useEffect, useRef, useState } from "react";
import { ExternalLink, FileText, Layers, PanelRightOpen } from "lucide-react";

import { cn, hostOf, percent } from "@/lib/format.js";
import { Badge, IconButton } from "@/components/ui/Button.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";

/** Thin horizontal meter - cheaper to read than a float like 0.62. */
function ScoreBar({ label, value, tone = "bg-accent" }) {
  const shown = Number.isFinite(value);
  return (
    <Tooltip content={`${label}: ${shown ? value.toFixed(3) : "not available"}`}>
      <span className="flex items-center gap-1.5 text-[10.5px] text-muted">
        <span className="w-9 shrink-0 tracking-wide uppercase">{label}</span>
        <span className="relative h-1 w-10 overflow-hidden rounded-full bg-surface-3">
          <span className={cn("absolute inset-y-0 left-0 rounded-full", tone)} style={{ width: shown ? `${Math.max(6, Math.min(100, value * 100))}%` : "0%" }} />
        </span>
        <span className="font-mono tabular-nums">{shown ? percent(value) : "-"}</span>
      </span>
    </Tooltip>
  );
}

function SourceCard({ source, index, active, onSelect, onOpenChunk, compactLayout, scrollOnActive = false }) {
  const [expanded, setExpanded] = useState(false);
  const cardRef = useRef(null);

  // When the reader clicks a [n] marker in the answer, the matching card brings
  // itself into view. Doing it here (instead of a document.getElementById lookup)
  // keeps the rail and the inline list free of colliding element ids.
  useEffect(() => {
    if (active && scrollOnActive) cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active, scrollOnActive]);
  const snippet = source.snippet ?? "";
  const clip = compactLayout && !expanded ? 200 : Number.POSITIVE_INFINITY;
  const text = snippet.length > clip ? `${snippet.slice(0, clip)}...` : snippet;
  const number = source.citation ?? index + 1;

  return (
    <li
      ref={cardRef}
      data-citation={number}
      className={cn(
        "group rounded-xl border p-2.5 transition-colors",
        active
          ? "border-[color:color-mix(in_oklab,var(--brand)_55%,transparent)] bg-[color:color-mix(in_oklab,var(--brand)_9%,var(--surface))]"
          : "border-line bg-surface hover:border-line-strong",
      )}
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => onSelect?.(number)}
          className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-md border border-line bg-surface-2 font-mono text-[11px] font-semibold text-ink-soft hover:border-[color:var(--brand)] hover:text-ink"
          title={`Jump to citation [${number}] in the answer`}
          aria-label={`Citation ${number}`}
        >
          {number}
        </button>

        <div className="min-w-0 flex-1">
          <a
            href={source.url || undefined}
            target="_blank"
            rel="noreferrer noopener"
            className="line-clamp-2 text-[13px] leading-snug font-medium text-ink hover:text-[color:var(--brand)]"
            title={source.title}
          >
            {source.title || hostOf(source.url)}
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted">
            <span className="inline-flex items-center gap-1 font-mono">
              <FileText className="size-3" aria-hidden />
              {hostOf(source.url)}
            </span>
            {source.heading_path ? (
              <span className="inline-flex min-w-0 items-center gap-1" title={source.heading_path}>
                <Layers className="size-3 shrink-0" aria-hidden />
                <span className="max-w-[15ch] truncate">{String(source.heading_path).split(" > ").slice(-1)[0]}</span>
              </span>
            ) : null}
            <span className="font-mono">chunk {Number(source.chunk_index ?? 0) + 1}</span>
          </div>
        </div>

        {onOpenChunk && source.document_id ? (
          <Tooltip content="Preview this chunk in the corpus">
            <IconButton
              label="Open chunk preview"
              size="icon-sm"
              variant="ghost"
              onClick={() => onOpenChunk(source.document_id, source.chunk_index, source.chunk_id)}
            >
              <PanelRightOpen className="size-3.5" />
            </IconButton>
          </Tooltip>
        ) : null}
      </div>

      {text ? (
        <p className="mt-2 border-l-2 border-line ps-2 font-mono text-[11.5px] leading-relaxed break-words text-ink-soft">
          {text}
          {clip !== Number.POSITIVE_INFINITY ? (
            <button type="button" onClick={() => setExpanded((value) => !value)} className="ms-1 text-[color:var(--brand)] hover:underline">
              {expanded ? "less" : "more"}
            </button>
          ) : null}
        </p>
      ) : null}

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <ScoreBar label="Vector" value={Number(source.similarity)} />
        {Number(source.keyword_score) > 0 ? <ScoreBar label="Keyword" value={Number(source.keyword_score)} tone="bg-[color:var(--info)]" /> : null}
        {source.rerank_score !== null && source.rerank_score !== undefined ? (
          <ScoreBar label="Rank" value={Number(source.rerank_score)} tone="bg-[color:var(--warn)]" />
        ) : null}
        {(source.matched_by ?? []).length > 1 ? <Badge tone="info">both arms</Badge> : null}
        {source.url ? (
          <a
            href={source.url}
            target="_blank"
            rel="noreferrer noopener"
            className="ms-auto inline-flex items-center gap-1 text-[11px] text-muted hover:text-[color:var(--brand)]"
          >
            source <ExternalLink className="size-3" />
          </a>
        ) : null}
      </div>
    </li>
  );
}

/**
 * @param {{sources: object[], activeCitation?: number|null, onSelect?: (n:number)=>void,
 *          onOpenChunk?: (documentId, chunkIndex, chunkId)=>void, variant?: "rail"|"inline",
 *          title?: string, emptyHint?: string}} props
 */
export function SourceList({
  sources = [],
  activeCitation = null,
  onSelect,
  onOpenChunk,
  variant = "rail",
  title = "Sources",
  emptyHint,
}) {
  if (!sources.length) {
    return (
      <p className="rounded-xl border border-dashed border-line px-3 py-4 text-center text-[12px] leading-relaxed text-muted">
        {emptyHint ?? "No sources - this answer was not grounded in your saved pages."}
      </p>
    );
  }

  const list = (
    <ol className={cn("space-y-2", variant === "rail" ? "pe-1" : "")}>
      {sources.map((source, index) => (
        <SourceCard
          key={`${source.citation ?? index}-${source.chunk_id ?? source.document_id}`}
          source={source}
          index={index}
          active={activeCitation === (source.citation ?? index + 1)}
          onSelect={onSelect}
          onOpenChunk={onOpenChunk}
          compactLayout
          scrollOnActive={variant === "rail"}
        />
      ))}
    </ol>
  );

  if (variant === "inline") {
    return (
      <div className="mt-3">
        <p className="mb-2 text-[11px] font-semibold tracking-wide text-muted uppercase">{title}</p>
        {list}
      </div>
    );
  }

  return (
    <section aria-label="Cited sources" className="flex h-full flex-col">
      <header className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <h2 className="text-[12px] font-semibold tracking-wide text-muted uppercase">
          {title} <span className="ms-1 font-mono text-ink">{sources.length}</span>
        </h2>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">{list}</div>
    </section>
  );
}

export default SourceList;
