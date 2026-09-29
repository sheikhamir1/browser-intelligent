/**
 * Chat route (`/chat` for a scratch thread, `/c/:id` for a saved one).
 *
 * The page itself is deliberately thin - it owns only *view* state (draft text,
 * which citation is highlighted, whether the rail is open) and delegates the
 * transcript + streaming to `useChatStream`. That is what makes the hard part
 * (SSE, ids, cancellation) testable in isolation.
 *
 * Scoping: when the Library sends you here with selected documents, retrieval is
 * restricted to them (`document_ids`), shown as a removable chip above the
 * composer. The citation rail on the right is the last answer's sources, kept
 * mounted while you scroll so a [n] click always has something to highlight.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import {
  Download,
  Layers,
  PanelRightClose,
  PanelRightOpen,
  Pin,
  PinOff,
  RefreshCcw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { downloadConversation } from "@/lib/api.js";
import { describeOverrides } from "@/lib/overrides.js";
import { queryKeys } from "@/lib/queryClient.js";
import { useQueryClient } from "@tanstack/react-query";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, Tooltip } from "@/components/ui/Overlays.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { ChatWindow } from "@/components/chat/ChatWindow.jsx";
import { Composer, clearDraft } from "@/components/chat/Composer.jsx";
import { SourceList } from "@/components/chat/SourceList.jsx";
import { RetrievalPanel } from "@/components/chat/RetrievalPanel.jsx";
import { useChatStream } from "@/hooks/useChatStream.js";
import {
  useClearConversation,
  useConfig,
  useConversation,
  useDeleteConversation,
  useDocumentList,
  usePatchConversation,
  useRegenerateTitle,
} from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";
import { useDrawerStore, useIngestStore, useScopeStore } from "@/store/uiStore.js";

/** Starter questions, derived from what is actually in the corpus. */
function useStarterQuestions() {
  const documents = useDocumentList({ limit: 6, sort: "newest" });
  return useMemo(() => {
    const items = documents.data?.items ?? [];
    if (!items.length) return [];
    const questions = [
      `What are the three most important points in "${items[0].title}"?`,
      items.length > 1 ? `Compare "${items[0].title}" and "${items[1].title}".` : null,
      `What did I save recently that is about ${
        (items[0].tags ?? [])[0] ?? (items[0].title ?? "").split(" ").slice(0, 3).join(" ")
      }?`,
      "Summarise everything in my knowledge base in one paragraph.",
    ].filter(Boolean);
    return questions.slice(0, 4);
  }, [documents.data]);
}

export function ChatPage() {
  const { id: conversationId = null } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const client = useQueryClient();

  const config = useConfig().data;
  const overrides = useSettings((state) => state.overrides);
  const showSourceRail = useSettings((state) => state.showSourceRail);
  const setShowSourceRail = useSettings((state) => state.setShowSourceRail);
  const showDebug = useSettings((state) => state.showRetrievalDebug);
  const setShowDebug = useSettings((state) => state.setShowRetrievalDebug);

  const scope = useScopeStore((state) => state.ids);
  const clearScope = useScopeStore((state) => state.clear);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);
  const openIngest = useIngestStore((state) => state.openDialog);

  const conversation = useConversation(conversationId);
  const patchConversation = usePatchConversation(conversationId ?? "");
  const regenerateTitle = useRegenerateTitle(conversationId ?? "");
  const clearThread = useClearConversation(conversationId ?? "");
  const deleteThread = useDeleteConversation();

  const [input, setInput] = useState(() => (location.state?.draft ? String(location.state.draft) : ""));
  const [activeCitation, setActiveCitation] = useState(null);
  const [panelOpen, setPanelOpen] = useState(false);

  const starters = useStarterQuestions();

  const stream = useChatStream({
    conversationId,
    documentIds: scope,
    onConversationCreated: useCallback(
      (createdId) => {
        // Adopt the server id without adding a history entry, so "back" still
        // leaves the chat the way the user left it.
        navigate(`/c/${createdId}`, { replace: true });
        client.invalidateQueries({ queryKey: queryKeys.conversation(createdId) });
      },
      [client, navigate],
    ),
  });

  // A question handed over from another page (`/search` -> "ask about this").
  useEffect(() => {
    const pending = location.state?.question;
    if (!pending) return;
    setInput("");
    navigate(location.pathname, { replace: true, state: {} });
    void stream.send(pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per hand-off
  }, [location.key]);

  const messages = stream.messages;
  const lastAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  const sources = lastAssistant?.sources ?? [];

  // Keep the rail pointed at the newest answer.
  useEffect(() => {
    setActiveCitation(null);
  }, [messages.length]);

  const ask = useCallback(
    (text) => {
      setInput("");
      clearDraft(conversationId);
      void stream.send(text);
    },
    [conversationId, stream],
  );

  const exportAs = (format) => {
    if (!conversationId) {
      // Scratch thread: build the file locally, since there is nothing stored.
      const markdown = messages
        .map((message) => `### ${message.role === "user" ? "Question" : "Answer"}\n\n${message.content ?? ""}`)
        .join("\n\n");
      const blob = new Blob([`# Chat transcript\n\n${markdown}\n`], { type: "text/markdown" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `chat-${new Date().toISOString().slice(0, 10)}.md`;
      link.click();
      URL.revokeObjectURL(link.href);
      toast.success("Downloaded the transcript from this session");
      return;
    }
    downloadConversation(conversationId, format).catch((error) => toast.error(`Export failed: ${error.message}`));
  };

  return (
    <div className="flex min-h-0 flex-1">
      <section className="flex min-w-0 flex-1 flex-col">
        <Header
          title={conversation.data?.title || (conversationId ? "Conversation" : "New chat")}
          subtitle={
            conversationId
              ? `${conversation.data?.message_count ?? messages.length} messages${
                  conversation.data?.model ? ` · ${conversation.data.model}` : ""
                }`
              : "Not saved until you ask a question"
          }
          actions={
            <>
              {sources.length ? (
                <Tooltip content={showSourceRail ? "Hide the citation rail" : "Show the citation rail"}>
                  <IconButton
                    label="Toggle citation rail"
                    variant="ghost"
                    className="hidden xl:inline-flex"
                    onClick={() => setShowSourceRail(!showSourceRail)}
                  >
                    {showSourceRail ? <PanelRightClose className="size-4" /> : <PanelRightOpen className="size-4" />}
                  </IconButton>
                </Tooltip>
              ) : null}
              <Tooltip content="Retrieval & generation settings">
                <IconButton label="Open retrieval settings" variant="ghost" onClick={() => setPanelOpen(true)}>
                  <SlidersHorizontal className="size-4" />
                </IconButton>
              </Tooltip>
              <Menu>
                <IconButton label="Conversation actions" variant="ghost">
                  <Layers className="size-4" />
                </IconButton>
                <MenuContent>
                  <MenuItem icon={<Sparkles className="size-3.5" />} disabled={!conversationId} onSelect={() => regenerateTitle.mutate(conversationId)}>
                    Re-title with model
                  </MenuItem>
                  <MenuItem
                    icon={conversation.data?.pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                    disabled={!conversationId}
                    onSelect={() => patchConversation.mutate({ pinned: !conversation.data?.pinned })}
                  >
                    {conversation.data?.pinned ? "Unpin conversation" : "Pin conversation"}
                  </MenuItem>
                  <MenuItem icon={<Download className="size-3.5" />} onSelect={() => exportAs("markdown")}>
                    Export as Markdown
                  </MenuItem>
                  <MenuItem icon={<Download className="size-3.5" />} onSelect={() => exportAs("json")}>
                    Export as JSON
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem icon={<RefreshCcw className="size-3.5" />} disabled={!conversationId} onSelect={() => clearThread.mutate()}>
                    Clear messages
                  </MenuItem>
                  <MenuItem icon={<Trash2 className="size-3.5" />} danger disabled={!conversationId} onSelect={() => deleteThread.mutate(conversationId)}>
                    Delete conversation
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          }
        />

        {scope.length ? (
          <div className="flex items-center gap-2 border-b border-line bg-[color:color-mix(in_oklab,var(--brand)_8%,transparent)] px-4 py-1.5 text-[12px]">
            <Badge tone="brand">
              <Layers className="size-3" aria-hidden /> scoped to {scope.length} document{scope.length === 1 ? "" : "s"}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-muted">
              Retrieval only searches these documents. Clear it to ask the whole corpus.
            </span>
            <button type="button" onClick={clearScope} className="inline-flex items-center gap-1 text-muted hover:text-ink">
              <X className="size-3" aria-hidden /> clear
            </button>
          </div>
        ) : null}

        <ChatWindow
          threadKey={conversationId ?? "scratch"}
          messages={messages}
          phase={stream.phase}
          stageMessage={stream.stageMessage}
          isBusy={stream.isBusy}
          loading={Boolean(conversationId) && conversation.isLoading && !messages.length}
          suggestions={starters}
          onSend={ask}
          onStop={stream.stop}
          onRetry={stream.retry}
          showDebug={showDebug}
          onToggleDebug={() => setShowDebug(!showDebug)}
          onSelectCitation={setActiveCitation}
          onOpenChunk={(documentId, chunkIndex) => openAtChunk(documentId, chunkIndex)}
          onPreviewRetrieval={() => setPanelOpen(true)}
          emptyAction={
            !starters.length ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button variant="primary" size="md" onClick={() => openIngest()} icon={<Sparkles className="size-4" />}>
                  Save your first page
                </Button>
                <span className="text-[12px] text-muted">or paste a note - the library accepts text too</span>
              </div>
            ) : null
          }
        />

        <Composer
          conversationId={conversationId}
          value={input}
          onChange={setInput}
          onSend={ask}
          onStop={stream.stop}
          busy={stream.isBusy}
          scopeIds={scope}
          onClearScope={clearScope}
          onOpenRetrieval={() => setPanelOpen(true)}
          retrievalSummary={describeOverrides(overrides, config)}
          maxChars={config?.limits?.max_message_chars ?? 8000}
        />
      </section>

      {/* Citation rail: only for the newest answer; sticky so it survives scrolling. */}
      {showSourceRail && sources.length ? (
        <aside className="hidden w-[21rem] shrink-0 border-l border-line bg-surface/60 xl:flex xl:flex-col">
          <SourceList
            sources={sources}
            activeCitation={activeCitation}
            onSelect={setActiveCitation}
            onOpenChunk={(documentId, chunkIndex) => openAtChunk(documentId, chunkIndex)}
            title={`Sources for the last answer`}
          />
        </aside>
      ) : null}

      <RetrievalPanel
        open={panelOpen}
        onOpenChange={setPanelOpen}
        conversation={conversation.data}
        question={input}
        scopedDocumentIds={scope}
      />
    </div>
  );
}

export default ChatPage;
