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
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useLocation } from "react-router-dom";
import {
  Download,
  Layers,
  PanelLeft,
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
import { AnimatePresence } from "framer-motion";
import { Group, Panel, Separator, useDefaultLayout, usePanelRef } from "react-resizable-panels";
import { toast } from "sonner";

import { downloadAnswer, downloadConversation } from "@/lib/api.js";
import { describeOverrides } from "@/lib/overrides.js";
import { queryKeys } from "@/lib/queryClient.js";
import { useQueryClient } from "@tanstack/react-query";
import { Badge, Button, IconButton } from "@/components/ui/Button.jsx";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tooltip } from "@/components/ui/Overlays.jsx";
import { ErrorState } from "@/components/ui/Surfaces.jsx";
import { Header } from "@/components/layout/Header.jsx";
import { ChatWindow } from "@/components/chat/ChatWindow.jsx";
import { downloadAnswerMarkdown } from "@/components/chat/ChatMessage.jsx";
import { Composer, clearDraft } from "@/components/chat/Composer.jsx";
import { ConversationsRail } from "@/components/chat/ConversationsRail.jsx";
import { SourceList } from "@/components/chat/SourceList.jsx";
import { RetrievalPanel } from "@/components/chat/RetrievalPanel.jsx";
import { useChatStream } from "@/hooks/useChatStream.js";
import { useMediaQuery } from "@/hooks/useMediaQuery.js";
import {
  errorMessage,
  useClearConversation,
  useCollections,
  useConfig,
  useConversation,
  useDeleteConversation,
  useDocumentList,
  useMessageFeedback,
  useMessageSuggestions,
  usePatchConversation,
  useRegenerateTitle,
} from "@/hooks/queries.js";
import { useSettings } from "@/store/settingsStore.js";
import { useDrawerStore, useIngestStore, useScopeStore } from "@/store/uiStore.js";

/**
 * Persisted sizing for the conversation-history / thread / citation-rail split
 * (wide screens only). Three panels, so the layout id is versioned apart from
 * the older two-panel one: a saved layout must list the same panel ids as the
 * group that restores it.
 */
const CHAT_LAYOUT_ID = "browser-intelligence:chat-panels";
const HISTORY_PANEL_ID = "conversations";
const RAIL_PANEL_ID = "rail";
const HISTORY_DEFAULT = "17rem";
const HISTORY_MIN = "16rem";
const HISTORY_MAX = "24rem";
const THREAD_MIN = "24rem";
const RAIL_DEFAULT = "21rem";
const RAIL_MIN = "16rem";
/** Generous but bounded: a wider rail than this starves the transcript. */
const RAIL_MAX = "48rem";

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
  const collectionIds = useScopeStore((state) => state.collectionIds);
  const collectionNames = useScopeStore((state) => state.collectionNames);
  const clearCollections = useScopeStore((state) => state.clearCollections);
  const chunkIds = useScopeStore((state) => state.chunkIds);
  const chunkLabels = useScopeStore((state) => state.chunkLabels);
  const clearScope = useScopeStore((state) => state.clear);
  const toggleCollection = useScopeStore((state) => state.toggleCollection);
  const openAtChunk = useDrawerStore((state) => state.openAtChunk);
  const openIngest = useIngestStore((state) => state.openDialog);
  const collections = useCollections();
  const collectionOptions = collections.data?.items ?? [];

  const conversation = useConversation(conversationId);
  const patchConversation = usePatchConversation(conversationId ?? "");
  const regenerateTitle = useRegenerateTitle(conversationId ?? "");
  const clearThread = useClearConversation(conversationId ?? "");
  const deleteThread = useDeleteConversation();

  const [input, setInput] = useState(() => (location.state?.draft ? String(location.state.draft) : ""));
  const [activeCitation, setActiveCitation] = useState(null);
  // F-UX-07: transient rail-card hover, highlights the matching marker in the
  // answer without changing the click-selected citation (or scrolling).
  const [hoverCitation, setHoverCitation] = useState(null);
  const [panelOpen, setPanelOpen] = useState(false);

  const starters = useStarterQuestions();

  const stream = useChatStream({
    conversationId,
    documentIds: scope,
    collectionIds,
    chunkIds,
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
  // The engine/model that actually answered the last question (captured from the
  // stream's `meta` frame), not the conversation's stored default - so picking a
  // different provider in the composer is reflected here, not stuck on the default.
  const subModel = lastAssistant?.model ?? conversation.data?.model ?? null;

  // F-UX-08/09/11: rate the answer, fetch its follow-up suggestions, export it.
  const feedbackMutation = useMessageFeedback(conversationId ?? "");
  const followUpsQuery = useMessageSuggestions(conversationId, lastAssistant?.id, {
    enabled: Boolean(conversationId && lastAssistant?.id && !stream.isBusy && lastAssistant.status !== "streaming"),
  });
  const onFeedback = useCallback(
    (message, rating) => {
      if (!conversationId || !message?.id) return;
      feedbackMutation.mutate({ messageId: message.id, rating });
    },
    [conversationId, feedbackMutation],
  );
  const onExportAnswer = useCallback(
    (message) => {
      if (conversationId && message?.id && /^[0-9a-f-]{36}$/i.test(String(message.id))) {
        downloadAnswer(conversationId, message.id)
          .then(() => toast.success("Answer downloaded as Markdown"))
          .catch((error) => toast.error(`Export failed: ${error.message}`));
        return;
      }
      // Scratch/pending answer: build the Markdown locally from what we have.
      downloadAnswerMarkdown(message);
      toast.success("Answer downloaded as Markdown");
    },
    [conversationId],
  );

// --- Chat's own panels: history on the left, citations on the right --------
  const isWide = useMediaQuery("(min-width: 1280px)");
  const { defaultLayout: chatLayout, onLayoutChanged: saveChatLayout } = useDefaultLayout({
    id: CHAT_LAYOUT_ID,
    // Only a real drag is remembered: both rails hide themselves when they have
    // nothing to show, and that must not overwrite the user's chosen width.
    onlySaveAfterUserInteractions: true,
  });
  const railPanel = usePanelRef();
  const historyPanel = usePanelRef();
  // Persisted like the citation rail: dragging the panel shut and the header
  // toggle must agree, including after a reload.
  const showHistoryPanel = useSettings((state) => state.showHistoryPanel);
  const setShowHistoryPanel = useSettings((state) => state.setShowHistoryPanel);
  // Narrow screens have no panel group, so history opens as an overlay instead.
  const [historyOverlay, setHistoryOverlay] = useState(false);

  // Which answer the sources rail is showing. It follows the newest answer by
  // default; clicking the eye (or a [n] marker) on an older answer pins that
  // answer's sources instead - the rail is a per-message inspector, not a
  // last-message-only widget. A pin clears when the transcript grows, so a new
  // answer takes the panel back.
  const [railPinId, setRailPinId] = useState(null);
  useEffect(() => setRailPinId(null), [messages.length]);
  const railMessage = railPinId ? messages.find((message) => message.id === railPinId) : lastAssistant;
  const railSources = railMessage?.sources ?? [];
  const railTitle = railPinId ? "Sources for the answer you selected" : "Sources for the last answer";

  const showMessageSources = useCallback(
    (message) => {
      if (!message?.sources?.length) return;
      setRailPinId(message.id);
      // Asking for sources implies wanting to see them: reopen a hidden rail.
      if (!showSourceRail) setShowSourceRail(true);
    },
    [showSourceRail, setShowSourceRail],
  );

  const railVisible = isWide && showSourceRail && railSources.length > 0;
  const historyVisible = isWide && showHistoryPanel;

  const onChatLayoutChanged = useCallback(
    (layout, meta) => {
      saveChatLayout(layout, meta);
      if (!meta?.isUserInteraction) return;
      // Dragging a rail shut is the same intent as its header toggle, so both
      // directions are written back to the state that drives it.
      if ((layout[RAIL_PANEL_ID] ?? 0) <= 0) setShowSourceRail(false);
      else setShowSourceRail(true);
      if ((layout[HISTORY_PANEL_ID] ?? 0) <= 0) setShowHistoryPanel(false);
      else setShowHistoryPanel(true);
    },
    [saveChatLayout, setShowSourceRail, setShowHistoryPanel],
  );

  useLayoutEffect(() => {
    const panel = historyPanel.current;
    if (!panel) return;
    if (historyVisible) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [historyVisible, historyPanel]);

  useLayoutEffect(() => {
    const panel = railPanel.current;
    if (!panel) return;
    if (railVisible) {
      if (panel.isCollapsed()) panel.expand();
    } else if (!panel.isCollapsed()) {
      panel.collapse();
    }
  }, [railVisible, railPanel]);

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

  const thread = (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <Header
          title={conversation.data?.title || (conversationId ? "Conversation" : "New chat")}
          subtitle={
            conversationId
              ? `${conversation.data?.message_count ?? messages.length} messages${
                  subModel ? ` · ${subModel}` : ""
                }`
              : "Not saved until you ask a question"
          }
          actions={
            <>
              {/* History lives inside Chat: a panel on wide screens, an overlay below. */}
{isWide ? (
              <Tooltip content={showHistoryPanel ? "Hide conversation history" : "Show conversation history"}>
                <IconButton label="Toggle conversation history" variant="ghost" className="hidden xl:inline-flex" onClick={() => setShowHistoryPanel(!showHistoryPanel)}>
                  <PanelLeft className="size-4" />
                </IconButton>
              </Tooltip>
            ) : (
                <Tooltip content="Conversation history">
                  <IconButton label="Show conversation history" variant="ghost" onClick={() => setHistoryOverlay(true)}>
                    <PanelLeft className="size-4" />
                  </IconButton>
                </Tooltip>
              )}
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
                <MenuTrigger asChild>
                  <IconButton label="Conversation actions" variant="ghost">
                    <Layers className="size-4" />
                  </IconButton>
                </MenuTrigger>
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

        {collectionIds.length && !chunkIds.length ? (
          <div className="flex items-center gap-2 border-b border-line bg-[color:color-mix(in_oklab,var(--brand)_8%,transparent)] px-4 py-1.5 text-[12px]">
            <Badge tone="brand">
              <Layers className="size-3" aria-hidden /> scoped to {collectionIds.length} collection
              {collectionIds.length === 1 ? "" : "s"}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-muted">
              Only documents filed into{" "}
              <span className="text-ink-soft">
                {collectionIds
                  .slice(0, 3)
                  .map((id) => collectionNames[id] ?? id.slice(0, 8))
                  .join(" · ")}
                {collectionIds.length > 3 ? ` +${collectionIds.length - 3} more` : ""}
              </span>{" "}
              are searched.
            </span>
            <button type="button" onClick={clearCollections} className="inline-flex items-center gap-1 text-muted hover:text-ink">
              <X className="size-3" aria-hidden /> clear
            </button>
          </div>
        ) : null}

        {chunkIds.length ? (
          <div className="flex items-center gap-2 border-b border-line bg-[color:color-mix(in_oklab,var(--brand)_8%,transparent)] px-4 py-1.5 text-[12px]">
            <Badge tone="brand">
              <Layers className="size-3" aria-hidden /> scoped to {chunkIds.length} chunk{chunkIds.length === 1 ? "" : "s"}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-muted">
              Only these passages are sent to the model.{" "}
              <span className="text-ink-soft">
                {chunkIds
                  .slice(0, 3)
                  .map((id) => {
                    const label = chunkLabels[id];
                    return label ? `${label.title} · chunk ${Number(label.chunkIndex ?? 0) + 1}` : id.slice(0, 8);
                  })
                  .join(" · ")}
                {chunkIds.length > 3 ? ` +${chunkIds.length - 3} more` : ""}
              </span>
            </span>
            <button type="button" onClick={clearScope} className="inline-flex items-center gap-1 text-muted hover:text-ink">
              <X className="size-3" aria-hidden /> clear
            </button>
          </div>
        ) : scope.length ? (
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

        {conversationId && conversation.isError ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <ErrorState
              title="Could not load this conversation"
              error={errorMessage(conversation.error)}
              onRetry={() => conversation.refetch()}
            />
          </div>
        ) : (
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
          activeCitation={activeCitation}
          activeMessageId={railMessage?.id ?? null}
          hoverCitation={hoverCitation}
          onShowSources={showMessageSources}
          onOpenChunk={(documentId, chunkIndex) => openAtChunk(documentId, chunkIndex)}
          onPreviewRetrieval={() => setPanelOpen(true)}
          onFeedback={onFeedback}
          onExportAnswer={onExportAnswer}
          followUps={followUpsQuery.data?.suggestions ?? []}
          onFollowUp={ask}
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
        )}

        <Composer
          conversationId={conversationId}
          value={input}
          onChange={setInput}
          onSend={ask}
          onStop={stream.stop}
          busy={stream.isBusy}
          scopeIds={scope}
          chunkIds={chunkIds}
          collectionIds={collectionIds}
          collectionNames={collectionNames}
          collectionOptions={collectionOptions}
          onToggleCollection={toggleCollection}
          onClearCollections={clearCollections}
          onClearScope={clearScope}
          onOpenRetrieval={() => setPanelOpen(true)}
          retrievalSummary={describeOverrides(overrides, config)}
          maxChars={config?.limits?.max_message_chars ?? 8000}
        />
      </section>
  );

  return (
    <div className="flex min-h-0 flex-1">
      {isWide ? (
        <Group
          id={CHAT_LAYOUT_ID}
          orientation="horizontal"
          defaultLayout={chatLayout}
          onLayoutChanged={onChatLayoutChanged}
        >
          <Panel
            id={HISTORY_PANEL_ID}
            panelRef={historyPanel}
            className="flex min-h-0 w-full flex-col"
            defaultSize={HISTORY_DEFAULT}
            minSize={HISTORY_MIN}
            maxSize={HISTORY_MAX}
            collapsible
            collapsedSize="0rem"
          >
            <ConversationsRail />
          </Panel>

          <Separator aria-label="Resize conversation history" className="separator" />

          <Panel id="thread" className="flex min-h-0 w-full flex-col border-l border-line" minSize={THREAD_MIN}>
            {thread}
          </Panel>

          <Separator aria-label="Resize citation rail" className="separator" />

          <Panel
            id={RAIL_PANEL_ID}
            panelRef={railPanel}
            className="flex min-h-0 w-full flex-col border-l border-line"
            defaultSize={RAIL_DEFAULT}
            minSize={RAIL_MIN}
            maxSize={RAIL_MAX}
            collapsible
            collapsedSize="0rem"
          >
            {railVisible ? (
              <SourceList
                sources={railSources}
                activeCitation={activeCitation}
                onSelect={setActiveCitation}
                onHover={setHoverCitation}
                onOpenChunk={(documentId, chunkIndex) => openAtChunk(documentId, chunkIndex)}
                title={railTitle}
              />
            ) : null}
          </Panel>
        </Group>
      ) : (
        thread
      )}

      <RetrievalPanel
        open={panelOpen}
        onOpenChange={setPanelOpen}
        conversation={conversation.data}
        question={input}
        scopedDocumentIds={scope}
        scopedCollectionIds={collectionIds}
        scopedChunkIds={chunkIds}
      />

      {/* Narrow screens have no panel group, so history opens as an overlay. */}
      <AnimatePresence>
        {historyOverlay ? <ConversationsRail overlay onNavigate={() => setHistoryOverlay(false)} /> : null}
      </AnimatePresence>
    </div>
  );
}

export default ChatPage;
