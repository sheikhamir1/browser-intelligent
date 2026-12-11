/**
 * Transcript viewport (spec §8.3 `ChatWindow`).
 *
 * Responsibilities beyond rendering bubbles:
 *   - stick-to-bottom: follow the stream, but the moment the user scrolls up we
 *     stop hijacking the viewport and offer a "jump to latest" pill (auto-scroll
 *     that fights the reader is the single most annoying chat bug);
 *   - citation focus: clicking [n] in an answer scrolls the matching card in the
 *     rail and flashes it for 1.2 s;
 *   - empty state: starter questions derived from the corpus (or a prompt to save
 *     a page when there is nothing yet).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, BookMarked, Sparkles } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button, Badge } from "@/components/ui/Button.jsx";
import { ChatMessage } from "@/components/chat/ChatMessage.jsx";
import { LoadingIndicator } from "@/components/chat/LoadingIndicator.jsx";

/** Distance (px) from the bottom within which we still auto-scroll. */
const STICK_THRESHOLD = 90;

/**
 * @param {{messages: object[], phase: string, stageMessage: string, isBusy: boolean,
 *          suggestions?: string[], onSend: (text:string)=>void,
 *          onRetry?: ()=>void, onSelectCitation?: (n:number)=>void,
 *          onShowSources?: (message:object)=>void,
 *          onOpenChunk?: Function, renderExtra?: React.ReactNode, loading?: boolean,
 *          emptyTitle?: string, emptyDescription?: string, emptyAction?: React.ReactNode}} props
 */
export function ChatWindow({
  messages,
  threadKey = null,
  phase,
  stageMessage,
  isBusy,
  suggestions = [],
  onSend,
  onRetry,
  onSelectCitation,
  onShowSources,
  onOpenChunk,
  onFeedback,
  onExportAnswer,
  followUps = [],
  onFollowUp,
  showDebug,
  onToggleDebug,
  onPreviewRetrieval,
  activeCitation = null,
  activeMessageId = null,
  hoverCitation = null,
  loading = false,
  emptyTitle = "Ask your browser history a question",
  emptyDescription = "Every page you save from the extension is cleaned, chunked and embedded, then answered with citations.",
  emptyAction,
}) {
  const scrollRef = useRef(null);
  const stickRef = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [flash, setFlash] = useState(null);

  const scrollToBottom = useCallback((behavior = "smooth") => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior });
    stickRef.current = true;
    setShowJump(false);
  }, []);

  // Jump straight to the bottom when the *thread* changes (not on every token),
  // before paint, so the switch never animates visibly.
  useLayoutEffect(() => {
    scrollToBottom("auto");
  }, [threadKey, scrollToBottom]);

  // Follow the stream while stuck to the bottom.
  useEffect(() => {
    if (stickRef.current) scrollToBottom("auto");
  }, [messages, phase, scrollToBottom]);

  const handleScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    const stuck = distance < STICK_THRESHOLD;
    stickRef.current = stuck;
    setShowJump(!stuck && messages.length > 0);
  };

  // Markers are highlighted by the parent (which owns `activeCitation`); the card
  // scrolls itself. We only flash the badge, and clear it on unmount.
  const flashTimer = useRef(null);
  useEffect(() => () => clearTimeout(flashTimer.current), []);
  const focusCitation = useCallback(
    (message, number) => {
      // The rail must be showing THIS message's sources for the marker to mean
      // anything, so a citation click pins the message the same way the eye does.
      onShowSources?.(message);
      onSelectCitation?.(number);
      setFlash(number);
      clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), 1400);
    },
    [onSelectCitation, onShowSources],
  );

  const lastAssistantIndex = [...messages].map((m) => m.role).lastIndexOf("assistant");

  if (!messages.length && !loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-10">
        <div className="w-full max-w-xl text-center">
          <span className="mx-auto grid size-12 place-items-center rounded-2xl border border-line bg-surface-2 text-[color:var(--brand)]">
            <BookMarked className="size-5" aria-hidden />
          </span>
          <h2 className="mt-4 text-lg font-semibold tracking-tight">{emptyTitle}</h2>
          <p className="mx-auto mt-1.5 max-w-md text-[13px] leading-relaxed text-muted">{emptyDescription}</p>
          {emptyAction ? <div className="mt-4 flex justify-center">{emptyAction}</div> : null}

          {suggestions.length ? (
            <div className="mt-6 text-left">
              <p className="mb-2 text-center text-[11px] font-semibold tracking-wide text-muted uppercase">
                Try one of these
              </p>
              <ul className="space-y-1.5">
                {suggestions.slice(0, 4).map((question) => (
                  <li key={question}>
                    <button
                      type="button"
                      onClick={() => onSend(question)}
                      className="group flex w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2.5 text-left text-[13px] text-ink-soft transition-colors hover:border-[color:color-mix(in_oklab,var(--brand)_45%,transparent)] hover:bg-surface-2 hover:text-ink"
                    >
                      <Sparkles className="size-3.5 shrink-0 text-muted transition-colors group-hover:text-[color:var(--brand)]" />
                      <span className="min-w-0 flex-1">{question}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} onScroll={handleScroll} className="h-full overflow-y-auto overscroll-contain px-3 py-4 sm:px-6">
        <ol className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {messages.map((message, index) => (
            <ChatMessage
              key={message.id ?? `${message.role}-${index}`}
              message={message}
              // The question this answer came from (the paired user row), so the
              // action row can offer "Copy prompt" next to "Copy answer".
              question={
                message.role === "assistant" && index > 0 && messages[index - 1]?.role === "user"
                  ? (messages[index - 1].content ?? "")
                  : ""
              }
              isLast={index === lastAssistantIndex}
              phase={phase}
              stageMessage={stageMessage}
              showDebug={Boolean(showDebug)}
              onToggleDebug={onToggleDebug}
              onRetry={onRetry}
              onPreviewRetrieval={index === lastAssistantIndex ? onPreviewRetrieval : undefined}
              onSelectCitation={focusCitation}
              onOpenChunk={onOpenChunk}
              onShowSources={onShowSources}
              onFeedback={onFeedback}
              onExportAnswer={onExportAnswer}
              suggestions={index === lastAssistantIndex && !isBusy ? followUps : []}
              onSuggestion={onFollowUp}
              activeCitation={message.id === activeMessageId ? activeCitation : null}
              hoverCitation={message.id === activeMessageId ? hoverCitation : null}
            />
          ))}

          {lastAssistantIndex === -1 && (isBusy || phase === "preparing" || phase === "searching") ? (
            <li>
              <LoadingIndicator phase={phase} stageMessage={stageMessage} />
            </li>
          ) : null}
          <li className="h-2" aria-hidden />
        </ol>
      </div>

      {showJump ? (
        <Button
          variant="secondary"
          size="sm"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full shadow-panel"
          onClick={() => scrollToBottom()}
        >
          <ArrowDown className="size-3.5" aria-hidden /> Jump to latest
        </Button>
      ) : null}

      {flash ? (
        <div className="pointer-events-none absolute top-3 right-3">
          <Badge tone="brand" className={cn("animate-[pop_160ms_ease-out]")}>
            highlighted source [{flash}]
          </Badge>
        </div>
      ) : null}
    </div>
  );
}

export default ChatWindow;
