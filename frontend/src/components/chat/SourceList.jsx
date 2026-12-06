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
import { PanelHeader } from "@/components/layout/PanelHeader.jsx";
import { Term } from "@/components/common/Term.jsx";

/**
 * One metric line: label, a bar that takes the remaining width, and the value.
 *
 * The previous version put three fixed-width meters (`w-9` label + `w-10` bar)
 * inside `flex-wrap`. In a resizable rail that can be dragged to ~14rem, each
 * meter was wider than the space left, so every metric wrapped onto its own
 * line and the `ms-auto` "source" link got stranded on a fourth one. A stacked
 * row with `flex-1` on the bar has no fixed width to overflow: it just gets
 * narrower with the panel.
 *
 * `fill` is separate from `display` on purpose. Several backend scores are not
 * 0..1 (keyword is BM25-like, the cross-encoder rerank score is a logit), so the
 * bar is drawn from a normalised `fill` while the text shows the honest value.
 */
function ScoreMeter({ label, fill, display, tone = "bg-accent", hint }) {
  const known = Number.isFinite(fill);
  return (
    <div className="flex items-center gap-2 text-[10.5px] text-muted" title={hint}>
      <span className="w-12 shrink-0 tracking-wide uppercase">{label}</span>
      <span className="relative h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-3">
        <span
          className={cn("absolute inset-y-0 left-0 rounded-full", tone)}
          style={{ width: known ? `${Math.max(4, Math.min(100, fill * 100))}%` : "0%" }}
        />
      </span>
      <span className="w-12 shrink-0 text-right font-mono tabular-nums text-ink-soft">{display}</span>
    </div>
  );
}

/**
 * `keyword_score` is BM25-ish: unbounded, so it can only be compared within one
 * result set. Normalising against the strongest hit in this list is what makes
 * the bar mean "relative to the best keyword match here".
 */
function normaliseKeyword(value, max) {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (!Number.isFinite(max) || max <= 0) return null;
  return value / max;
}

/** The reranker emits a logit; the ordinal position is what a reader can use. */
function rankLabel(source, index) {
  const rank = Number(source.rank);
  return Number.isFinite(rank) && rank > 0 ? `#${rank}` : `#${index + 1}`;
}

function SourceCard({ source, index, active, onSelect, onOpenChunk, compactLayout, scrollOnActive = false, maxKeyword = 0, total = 0, onHover }) {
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

  const similarity = Number(source.similarity);
  const keyword = Number(source.keyword_score);
  const keywordFill = normaliseKeyword(keyword, maxKeyword);
  // Rank is 1-based and the list is already ordered by it, so the bar reads as
  // "how close to the top of the list" without inventing a percentage.
  const rankFill = total > 1 ? 1 - index / (total - 1) : 1;

  return (
    <li
      ref={cardRef}
      data-citation={number}
      onMouseEnter={() => onHover?.(number)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={() => onHover?.(number)}
      onBlur={(event) => {
        if (event.relatedTarget instanceof Node && cardRef.current?.contains(event.relatedTarget)) return;
        onHover?.(null);
      }}
      className={cn(
        "group rounded-xl border p-3 transition-colors",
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
            <span className="inline-flex min-w-0 items-center gap-1 font-mono">
              <FileText className="size-3 shrink-0" aria-hidden />
              <span className="truncate">{hostOf(source.url)}</span>
            </span>
            {source.heading_path ? (
              <span className="inline-flex min-w-0 items-center gap-1" title={source.heading_path}>
                <Layers className="size-3 shrink-0" aria-hidden />
                <span className="max-w-[15ch] truncate">{String(source.heading_path).split(" > ").slice(-1)[0]}</span>
              </span>
            ) : null}
            <span className="shrink-0 font-mono">chunk {Number(source.chunk_index ?? 0) + 1}</span>
          </div>
        </div>

        {onOpenChunk && source.document_id ? (
          <Tooltip content="Preview this chunk in the corpus">
            <IconButton
              label="Open chunk preview"
              size="icon-sm"
              variant="ghost"
              className="shrink-0"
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

      {/* Metrics stack vertically: each row is label / flexible bar / value, so a
          narrow rail just shortens the bars instead of wrapping them apart. */}
      <div className="mt-2.5 space-y-1.5 border-t border-line pt-2">
        {Number.isFinite(similarity) ? (
          <ScoreMeter
            label={<Term term="embedding">Vector</Term>}
            fill={similarity}
            display={percent(similarity)}
            hint={`Cosine similarity between the question and this chunk: ${similarity.toFixed(4)}`}
          />
        ) : null}
        {keywordFill !== null ? (
          <ScoreMeter
            label={<Term term="keyword">Keyword</Term>}
            fill={keywordFill}
            tone="bg-[color:var(--info)]"
            display={keyword.toFixed(2)}
            hint={`Keyword (BM25) score ${keyword.toFixed(4)}, shown relative to the strongest keyword hit in this answer`}
          />
        ) : null}
        {source.rerank_score !== null && source.rerank_score !== undefined && Number.isFinite(Number(source.rerank_score)) ? (
          <ScoreMeter
            label={<Term term="reranker">Rerank</Term>}
            fill={rankFill}
            tone="bg-[color:var(--warn)]"
            display={rankLabel(source, index)}
            hint={`Reranked to position ${rankLabel(source, index)} by the cross-encoder (raw logit ${Number(source.rerank_score).toFixed(2)})`}
          />
        ) : null}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="min-w-0">
          {(source.matched_by ?? []).length > 1 ? <Badge tone="info">both arms</Badge> : null}
        </span>
        {source.url ? (
          <a
            href={source.url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted hover:text-[color:var(--brand)]"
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
  onHover,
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

  // One pass, so every keyword bar is drawn against the same reference point.
  const maxKeyword = sources.reduce((max, source) => Math.max(max, Number(source.keyword_score) || 0), 0);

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
          onHover={onHover}
          compactLayout
          scrollOnActive={variant === "rail"}
          maxKeyword={maxKeyword}
          total={sources.length}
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
    <section aria-label="Cited sources" className="rail-surface flex h-full min-h-0 flex-col">
      <PanelHeader title={title} count={sources.length} />
      <div className="min-h-0 flex-1 overflow-y-auto p-2.5">{list}</div>
    </section>
  );
}

export default SourceList;
