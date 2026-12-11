/**
 * One chat bubble (spec §8.3 `ChatMessage`).
 *
 * The assistant variant owns three things beyond the text:
 *   1. the citation markers (rendered by Markdown's rehypeCitations plugin and
 *      wired to `onSelectCitation`, which scrolls + flashes the matching card);
 *   2. the retrieval disclosure (effective query, strategy, per-stage timings) -
 *      the fastest way to tell a retrieval miss from a generation miss;
 *   3. recovery affordances (copy, retry, inspect sources) that stay available
 *      when the request errored half-way.
 */
import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Eye,
  Flag,
  ListTree,
  Quote,
  RefreshCcw,
  Search,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  User,
} from "lucide-react";

import { cn, copyText, duration, fullTime, number as fmtNumber } from "@/lib/format.js";
import { Badge } from "@/components/ui/Button.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";
import { Markdown } from "@/components/common/Markdown.jsx";
import { LoadingIndicator, AnswerSkeleton } from "@/components/chat/LoadingIndicator.jsx";

/** Map citation number -> source (explicit `citation`, else 1-based position). */
export function sourceForCitation(sources = [], number) {
  return sources.find((source) => Number(source.citation ?? -1) === number) ?? sources[Number(number) - 1] ?? null;
}

/** The one-answer Markdown export (F-UX-11), built client-side for scratch threads. */
export function buildAnswerMarkdown(message) {
  const sources = message?.sources ?? [];
  const lines = ["# Answer", "", message?.content ?? ""];
  if (sources.length) {
    lines.push("", "## Sources");
    sources.forEach((source, index) => {
      const number = source.citation ?? index + 1;
      const title = source.title || "Untitled source";
      const link = String(source.url ?? "").startsWith("http") ? `[${title}](${source.url})` : title;
      lines.push(`${number}. ${link}${source.heading_path ? ` — ${source.heading_path}` : ""}`);
      const snippet = String(source.snippet ?? "").split(/\s+/).join(" ").slice(0, 400);
      if (snippet) lines.push(`   > ${snippet}`);
    });
  }
  if (message?.model) lines.push("", `_Model: ${message.model}_`);
  lines.push("", `_Exported ${new Date().toISOString()}_`, "");
  return lines.join("\n");
}

/** Download `buildAnswerMarkdown(message)` in the browser (no server round-trip). */
export function downloadAnswerMarkdown(message) {
  const blob = new Blob([buildAnswerMarkdown(message)], { type: "text/markdown;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `answer-${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function ActionButton({ icon: Icon, label, onClick, active }) {
  return (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        onClick={onClick}
        className={cn(
          "inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--brand)]",
          active ? "bg-[color:var(--accent-soft)] text-ink" : "text-muted hover:bg-surface-2 hover:text-ink",
        )}
      >
        <Icon className="size-3.5" aria-hidden />
        <span className="hidden sm:inline">{label}</span>
      </button>
    </Tooltip>
  );
}

/** Copy button with a 1.2 s "copied" confirmation (self-contained, no toasts). */
function CopyAction({ text, label = "Copy" }) {
  const [copied, setCopied] = useState(false);
  return (
    <ActionButton
      icon={copied ? Check : Copy}
      label={copied ? "Copied" : label}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        }
      }}
    />
  );
}

/** Timing breakdown row, only rendered when the backend sent debug data. */
function RetrievalMeta({ retrieval, model }) {
  const timing = retrieval?.timing_ms ?? {};
  const stages = [
    ["vector", timing.vector_ms],
    ["keyword", timing.keyword_ms],
    ["fuse", timing.fuse_ms],
    ["rerank", timing.rerank_ms],
    ["total", timing.total_ms ?? retrieval?.latency_ms],
  ].filter(([, value]) => Number.isFinite(value));

  const rewritten = retrieval?.effective_query ?? retrieval?.rewritten_query;
  if (!stages.length && !rewritten && !retrieval?.strategy) return null;

  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted">
      {retrieval?.strategy ? (
        <Tooltip content={retrieval?.notes?.length ? String(retrieval.notes.join("; ")) : "Fusion strategy used for this answer"}>
          <span className="inline-flex items-center gap-1">
            <Search className="size-3" aria-hidden />
            {retrieval.strategy}
          </span>
        </Tooltip>
      ) : null}
      {rewritten ? (
        <Tooltip content={`The follow-up was rewritten into: "${rewritten}"`}>
          <span className="inline-flex max-w-[42ch] items-center gap-1">
            <ListTree className="size-3 shrink-0" aria-hidden />
            <span className="truncate italic">{rewritten}</span>
          </span>
        </Tooltip>
      ) : null}
      {stages.map(([label, value]) => (
        <span key={label} className="font-mono tabular-nums">
          {label} {Math.round(value)}ms
        </span>
      ))}
      {Number.isFinite(retrieval?.count) ? <span>{fmtNumber(retrieval.count)} passages</span> : null}
      {model ? <Badge mono>{model}</Badge> : null}
    </div>
  );
}

/**
 * @param {{message: object, isLast?: boolean, phase?: string, stageMessage?: string,
 *          showDebug?: boolean, onRetry?: ()=>void,
 *          onToggleDebug?: ()=>void, onSelectCitation?: (message:object, n:number)=>void,
 *          onShowSources?: (message:object)=>void,
 *          onPreviewRetrieval?: ()=>void,
 *          question?: string}} props
 */
export function ChatMessage({
  message,
  question = "",
  isLast = false,
  phase = "idle",
  stageMessage = "",
  showDebug = false,
  onRetry,
  onToggleDebug,
  onSelectCitation,
  onShowSources,
  onPreviewRetrieval,
  onFeedback,
  onExportAnswer,
  suggestions = [],
  onSuggestion,
  activeCitation = null,
  hoverCitation = null,
}) {
  const isUser = message.role === "user";
  const streaming = message.status === "streaming" && !message.content;
  const hasError = Boolean(message.error_message);
  const sources = message.sources ?? [];
  // Adaptive routing: "direct" = answered without retrieval, "clarify" = asked
  // back. Both legitimately have no sources, so the "not grounded" warning must
  // not fire for them.
  const mode = (message.retrieval ?? message.retrieval_meta)?.mode;

  // F-UX-06 citation hover-preview: which [n] is hovered/focused, and where.
  const contentRef = useRef(null);
  const [preview, setPreview] = useState(null);
  const showPreviewFor = (event) => {
    const box = contentRef.current;
    const target = event.target instanceof Element ? event.target.closest("[data-cite]") : null;
    if (!box || !target) {
      setPreview(null);
      return;
    }
    const number = Number(target.getAttribute("data-cite"));
    const source = sourceForCitation(sources, number);
    if (!source) {
      setPreview(null);
      return;
    }
    const boxRect = box.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    setPreview({ source, number, x: rect.left - boxRect.left, y: rect.bottom - boxRect.top });
  };

  // F-UX-07: highlight the focused/hovered citation marker IN the answer text.
  // Hover (rail card) wins over the click-selected citation; both clear cleanly.
  const highlightedCitation = hoverCitation ?? activeCitation;
  useEffect(() => {
    const box = contentRef.current;
    if (!box) return;
    box.querySelectorAll(".cite-highlighted").forEach((el) => {
      el.classList.remove("cite-highlighted");
      el.removeAttribute("aria-current");
    });
    if (highlightedCitation == null) return;
    box.querySelectorAll(`[data-cite="${highlightedCitation}"]`).forEach((el) => {
      el.classList.add("cite-highlighted");
      el.setAttribute("aria-current", "true");
    });
  }, [highlightedCitation, message.content]);

  // Opening a citation (click in answer or rail) scrolls the answer so the
  // marker itself is in view — hover-highlighting alone never scrolls.
  const prevActiveCitation = useRef(null);
  useEffect(() => {
    if (activeCitation == null || activeCitation === prevActiveCitation.current) {
      prevActiveCitation.current = activeCitation;
      return;
    }
    prevActiveCitation.current = activeCitation;
    contentRef.current
      ?.querySelector(`[data-cite="${activeCitation}"]`)
      ?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [activeCitation]);

  if (isUser) {
    return (
      <motion.li
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18 }}
        className="flex justify-end"
        data-role="user"
      >
        <div className="max-w-[85%] rounded-2xl rounded-br-md border border-line bg-surface-2 px-3.5 py-2.5 shadow-sm">
          <div className="mb-1 flex items-center justify-end gap-1.5 text-[10.5px] tracking-wide text-muted uppercase">
            <User className="size-3" aria-hidden /> you
            <span className="ms-1 hidden font-mono normal-case sm:inline" title={fullTime(message.created_at)}>
              {fullTime(message.created_at)}
            </span>
          </div>
          <p className="text-[13.5px] leading-relaxed whitespace-pre-wrap text-ink">{message.content}</p>
        </div>
      </motion.li>
    );
  }

  return (
    <motion.li
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.22 }}
      className="group/message"
      data-role="assistant"
    >
      <div
        className={cn(
          "rounded-2xl border px-4 py-3 transition-colors",
          hasError ? "border-[color:color-mix(in_oklab,var(--danger)_45%,transparent)] bg-[color:var(--danger-soft)]/40" : "border-line bg-surface",
        )}
      >
        <header className="mb-2 flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-semibold tracking-wide text-[color:var(--brand)] uppercase">
            <Quote className="size-3" aria-hidden /> answer
          </span>
          {message.pending ? <Badge tone="warn">streaming</Badge> : null}
          {mode === "direct" ? <Badge tone="neutral">chat</Badge> : null}
          {message.model ? <Badge mono>{message.model}</Badge> : null}
          {Number.isFinite(message.latency_ms) ? <Badge tone="neutral">{duration(message.latency_ms)}</Badge> : null}
          {(message.retrieval ?? message.retrieval_meta)?.stopped ? <Badge tone="neutral">stopped early</Badge> : null}
          {(message.retrieval ?? message.retrieval_meta)?.low_confidence ? (
            <Badge tone="warn" title="The similarity floor dropped every candidate; the answer is grounded on weak fallback hits. Verify before relying on it.">
              low confidence
            </Badge>
          ) : null}
          {sources.length ? (
            <button
              type="button"
              // Sources live in the right-hand rail, for every message: an inline
              // list stretched a two-word answer into a page, and the rail could
              // only ever show the newest one. Clicking pins THIS message's
              // sources there instead (opening the rail if it was hidden).
              onClick={() => onShowSources?.(message)}
              className="ms-auto inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-muted hover:bg-surface-2 hover:text-ink"
              title={`Show the ${sources.length} source${sources.length === 1 ? "" : "s"} for this answer in the sources panel`}
            >
              {sources.length} source{sources.length === 1 ? "" : "s"} <Eye className="size-3" aria-hidden />
            </button>
          ) : null}
        </header>

        {streaming ? (
          <AnswerSkeleton />
        ) : message.content ? (
          <div
            ref={contentRef}
            className="relative"
            onMouseOver={showPreviewFor}
            onMouseLeave={() => setPreview(null)}
            onFocus={showPreviewFor}
            onBlur={() => setPreview(null)}
          >
            <Markdown
              content={message.content}
              onCitation={(number) => {
                setPreview(null);
                onSelectCitation?.(message, number);
              }}
            />
            {preview ? (
              <div
                className="pointer-events-none absolute z-30 w-80 max-w-[85vw] rounded-xl border border-line bg-surface p-3 shadow-panel"
                style={{ left: `min(${preview.x}px, calc(100% - 21rem))`, top: preview.y + 6 }}
                role="tooltip"
                aria-label={`Source ${preview.number} preview`}
              >
                <div className="mb-1 flex flex-wrap items-center gap-1.5">
                  <Badge tone="brand" mono>
                    [{preview.number}]
                  </Badge>
                  {preview.source.heading_path ? (
                    <span className="min-w-0 truncate font-mono text-[10px] text-muted" title={preview.source.heading_path}>
                      {preview.source.heading_path}
                    </span>
                  ) : null}
                </div>
                <p className="line-clamp-2 text-[12.5px] leading-snug font-medium text-ink">
                  {preview.source.title || preview.source.url}
                </p>
                {preview.source.snippet ? (
                  <p className="mt-1 line-clamp-4 text-[12px] leading-relaxed text-ink-soft">{preview.source.snippet}</p>
                ) : null}
                <p className="mt-1.5 text-[10.5px] text-muted">Click [{preview.number}] to open the source in the panel</p>
              </div>
            ) : null}
            {/* Blinking caret only while the tail is still arriving. */}
            {message.status === "streaming" ? (
              <span className="ms-0.5 inline-block h-4 w-1.5 translate-y-0.5 animate-pulse rounded-sm bg-[color:var(--brand)]" aria-hidden />
            ) : null}
          </div>
        ) : (
          <LoadingIndicator phase={phase === "idle" ? "answering" : phase} stageMessage={stageMessage} compact />
        )}

        {hasError ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border border-[color:color-mix(in_oklab,var(--danger)_35%,transparent)] bg-surface px-2.5 py-2">
            <AlertTriangle className="size-3.5 text-[color:var(--danger)]" aria-hidden />
            <p className="min-w-0 flex-1 text-[12.5px] text-ink-soft">{message.error_message}</p>
            {isLast && onRetry ? (
              <button
                type="button"
                onClick={onRetry}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-2 px-2 py-1 text-[12px] font-medium hover:bg-surface-3"
              >
                <RefreshCcw className="size-3" aria-hidden /> Retry
              </button>
            ) : null}
          </div>
        ) : null}

        {/* Grounding warning - the spec's "No relevant info found" case. */}
        {!hasError && !sources.length && message.content && message.status !== "streaming" && mode !== "direct" && mode !== "clarify" ? (
          <p className="mt-3 rounded-lg border border-dashed border-line px-2.5 py-2 text-[12px] leading-relaxed text-muted">
            Nothing in the corpus matched this question, so the reply is not grounded in a saved page. Save the
            relevant page, lower the similarity floor, or raise <span className="font-mono">top_k</span> in Retrieval
            settings.
          </p>
        ) : null}

        {showDebug && isLast ? <RetrievalMeta retrieval={message.retrieval ?? message.retrieval_meta} model={message.model} /> : null}
<footer className="mt-2 flex flex-wrap items-center gap-0.5 border-t border-line/70 pt-2 opacity-70 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100">

          {question ? <CopyAction text={question} label="Copy prompt" /> : null}
          <CopyAction text={message.content ?? ""} label="Copy answer" />
          <ActionButton
            icon={Download}
            label="Export answer"
            onClick={() => (onExportAnswer ? onExportAnswer(message) : downloadAnswerMarkdown(message))}
          />
          {onFeedback && message.content && message.status !== "streaming" ? (
            <>
              <span className="mx-1 h-4 w-px bg-line" aria-hidden />
              <ActionButton
                icon={ThumbsUp}
                label="Good answer"
                active={message.feedback === "up"}
                onClick={() => onFeedback(message, message.feedback === "up" ? null : "up")}
              />
              <ActionButton
                icon={ThumbsDown}
                label="Bad answer"
                active={message.feedback === "down"}
                onClick={() => onFeedback(message, message.feedback === "down" ? null : "down")}
              />
              <ActionButton
                icon={Flag}
                label="Wrong citation"
                active={message.feedback === "wrong_citation"}
                onClick={() => onFeedback(message, message.feedback === "wrong_citation" ? null : "wrong_citation")}
              />
            </>
          ) : null}
          {isLast && onRetry && !hasError ? (
            <ActionButton icon={RefreshCcw} label="Ask again" onClick={onRetry} />
          ) : null}
          {onToggleDebug ? (
            <ActionButton icon={ListTree} label="Retrieval detail" onClick={onToggleDebug} active={showDebug} />
          ) : null}
          {isLast && onPreviewRetrieval ? <ActionButton icon={Search} label="Inspect retrieval" onClick={onPreviewRetrieval} /> : null}
        </footer>

        {suggestions.length && onSuggestion ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label="Suggested follow-ups">
            <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold tracking-wide text-muted uppercase">
              <Sparkles className="size-3" aria-hidden /> follow-ups
            </span>
            {suggestions.map((text) => (
              <button
                key={text}
                type="button"
                onClick={() => onSuggestion(text)}
                className="max-w-full truncate rounded-full border border-line bg-surface-2 px-2.5 py-1 text-[12px] text-ink-soft transition-colors hover:border-[color:color-mix(in_oklab,var(--brand)_45%,transparent)] hover:text-ink"
                title={text}
              >
                {text}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </motion.li>
  );
}

export default ChatMessage;
