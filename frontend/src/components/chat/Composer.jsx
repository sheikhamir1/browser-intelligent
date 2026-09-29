/**
 * Question composer.
 *
 * Behaviour worth spelling out:
 *   - Enter sends, Shift+Enter inserts a newline (users of chat tools expect this);
 *     Ctrl/Cmd+Enter also sends, which is the safe habit for editors where Enter
 *     inserts.
 *   - While an answer streams the send button becomes Stop, and the textarea
 *     stays editable so you can type the follow-up before the answer lands.
 *   - The draft is kept per conversation in a module-level map, so clicking into
 *     an older thread and back does not lose a half-typed question. It is
 *     intentionally *not* localStorage: a restart should start clean.
 */
import { useEffect, useRef } from "react";
import { CornerDownLeft, Layers, Loader2, Send, SlidersHorizontal, Square } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button, Badge } from "@/components/ui/Button.jsx";
import { Kbd } from "@/components/ui/Forms.jsx";
import { Tooltip } from "@/components/ui/Overlays.jsx";

/** conversationId | "__scratch__" -> draft text. */
const drafts = new Map();
const draftKey = (id) => id ?? "__scratch__";

export function clearDraft(id) {
  drafts.delete(draftKey(id));
}

export function Composer({
  conversationId = null,
  value,
  onChange,
  onSend,
  onStop,
  busy = false,
  disabled = false,
  disabledReason = "",
  maxChars = 8000,
  scopeIds = [],
  onClearScope,
  onOpenRetrieval,
  retrievalSummary = "",
  onSubmitHint = "Enter",
}) {
  const ref = useRef(null);
  const tooLong = value.length > maxChars;

  // Auto-grow up to ~8 lines, then scroll internally. Measuring after every
  // change (rather than only on height change) keeps IME composition smooth.
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.style.height = "0px";
    node.style.height = `${Math.min(node.scrollHeight, 208)}px`;
  }, [value]);

  // Restore this thread's draft on mount, save it on unmount.
  useEffect(() => {
    const key = draftKey(conversationId);
    const stored = drafts.get(key);
    if (stored && !value) onChange?.(stored);
    return () => {
      // Persist on unmount so a thread switch mid-sentence loses nothing.
      if (value) drafts.set(key, value);
      else drafts.delete(key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- store on unmount only
  }, [conversationId]);

  const send = () => {
    if (busy || disabled || !value.trim() || tooLong) return;
    drafts.delete(draftKey(conversationId));
    onSend?.(value.trim());
  };

  const remaining = maxChars - value.length;

  return (
    <div className="border-t border-line bg-surface/80 px-3 py-2.5 backdrop-blur-sm sm:px-4">
      <div className="mx-auto w-full max-w-3xl">
        {disabled && disabledReason ? (
          <p className="mb-2 rounded-lg border border-[color:color-mix(in_oklab,var(--warn)_35%,transparent)] bg-[color:var(--warn-soft)] px-2.5 py-1.5 text-[12px] text-ink-soft">
            {disabledReason}
          </p>
        ) : null}

        {scopeIds.length ? (
          <div className="mb-2 flex items-center gap-2 text-[12px] text-muted">
            <Badge tone="brand">
              <Layers className="size-3" aria-hidden />
              asking {scopeIds.length} document{scopeIds.length === 1 ? "" : "s"}
            </Badge>
            <button type="button" onClick={onClearScope} className="hover:text-ink hover:underline">
              ask the whole corpus instead
            </button>
          </div>
        ) : null}

        <div
          className={cn(
            "flex items-end gap-2 rounded-2xl border bg-surface-2 p-2 transition-colors",
            tooLong ? "border-[color:var(--danger)]" : "border-line focus-within:border-[color:color-mix(in_oklab,var(--brand)_55%,transparent)]",
          )}
        >
          <label htmlFor="composer" className="sr-only">
            Ask your knowledge base
          </label>
          <textarea
            id="composer"
            ref={ref}
            rows={1}
            value={value}
            disabled={disabled}
            placeholder="Ask something about the pages you saved..."
            aria-describedby="composer-help"
            onChange={(event) => onChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                send();
              } else if (event.key === "Escape" && busy) {
                onStop?.();
              }
            }}
            className="max-h-52 min-h-9 w-full resize-none bg-transparent px-1.5 py-1.5 text-[14px] leading-relaxed text-ink outline-none placeholder:text-muted/80 disabled:opacity-60"
          />

          <div className="flex shrink-0 items-center gap-1.5">
            {busy ? (
              <Button variant="secondary" size="md" icon={<Square className="size-3.5 fill-current" />} onClick={onStop}>
                Stop
              </Button>
            ) : (
              <Tooltip content={tooLong ? "Answer is too long for the API limit" : `Send (${onSubmitHint})`}>
                <Button
                  variant="primary"
                  size="md"
                  onClick={send}
                  disabled={!value.trim() || tooLong}
                  icon={value.trim() ? <Send className="size-3.5" /> : <CornerDownLeft className="size-3.5" />}
                >
                  <span className="hidden sm:inline">Ask</span>
                </Button>
              </Tooltip>
            )}
          </div>
        </div>

        <div id="composer-help" className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] text-muted">
          <span className="inline-flex items-center gap-1">
            <Kbd>{onSubmitHint}</Kbd> send <Kbd>Shift + Enter</Kbd> newline
          </span>
          {retrievalSummary ? (
            <button
              type="button"
              onClick={onOpenRetrieval}
              className="inline-flex items-center gap-1 hover:text-ink"
              title="Retrieval overrides for this question"
            >
              <SlidersHorizontal className="size-3" aria-hidden />
              {retrievalSummary}
            </button>
          ) : (
            <button type="button" onClick={onOpenRetrieval} className="inline-flex items-center gap-1 hover:text-ink">
              <SlidersHorizontal className="size-3" aria-hidden /> retrieval settings
            </button>
          )}
          {busy ? (
            <span className="inline-flex items-center gap-1 text-[color:var(--brand)]">
              <Loader2 className="size-3 animate-spin" aria-hidden /> generating - Esc stops
            </span>
          ) : null}
          {value.length > maxChars * 0.8 ? (
            <span className={cn("ms-auto font-mono tabular-nums", tooLong && "text-[color:var(--danger)]")}>
              {remaining} chars left
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default Composer;
