/**
 * The chat state machine: one hook that owns send / stream / stop / retry for a
 * thread, and treats the react-query message cache as the source of truth.
 *
 * Why it is written this way:
 *
 * - **The server owns the transcript.** Messages come from
 *   `GET /api/conversations/{id}/messages`. While an answer streams we keep a
 *   single `pending` bubble outside the cache, and on `done` we *append both
 *   messages to the cache* instead of refetching. That avoids the classic chat-UI
 *   flicker (list disappears and reappears) and keeps the ids the server assigned.
 * - **New chats adopt their id mid-flight.** With `conversationId = null` we POST
 *   without a thread; the `meta`/`done` frames carry the id the backend created,
 *   so we seed the cache for it and let the page swap the URL (`/c/:id`). A
 *   reload of that URL then renders exactly the same transcript from the server.
 * - **Cancellation is real.** `stop()` aborts fetch, which closes the socket; the
 *   backend notices the disconnect, stops paying for tokens and persists the
 *   partial answer (with `status: "error"`), so the partial text survives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { chatApi, conversationsApi } from "@/lib/api.js";
import { useConversationMessages } from "@/hooks/queries.js";
import { streamChat } from "@/lib/sse.js";
import { queryKeys } from "@/lib/queryClient.js";
import { useSettings } from "@/store/settingsStore.js";

/** Server row or local pending object -> the shape ChatMessage renders. */
export function normaliseMessage(row) {
  return {
    id: row.id ?? row.local_id ?? null,
    role: row.role,
    content: row.content ?? "",
    created_at: row.created_at ?? new Date().toISOString(),
    status: row.status ?? "complete",
    model: row.model ?? null,
    latency_ms: row.latency_ms ?? null,
    token_count: row.token_count ?? 0,
    sources: row.sources ?? [],
    retrieval: row.retrieval_meta ?? row.retrieval ?? {},
    error_message: row.error_message ?? row.error ?? null,
    // Answer feedback (F-UX-08): must survive normalisation or the pressed
    // state can never render after a reload.
    feedback: row.feedback ?? null,
    feedback_note: row.feedback_note ?? null,
    feedback_at: row.feedback_at ?? null,
    pending: Boolean(row.pending),
  };
}

/**
 * @param {object} options
 * @param {string|null} options.conversationId  `null` = scratch chat (no thread yet).
 * @param {string[]} [options.documentIds]      Restrict retrieval (scoped question).
 * @param {string[]} [options.collectionIds]    Restrict retrieval to these collections.
 * @param {string[]} [options.chunkIds]         Use exactly these chunks (skips ranking).
 * @param {(id: string) => void} [options.onConversationCreated]
 */
export function useChatStream({
  conversationId = null,
  documentIds = [],
  collectionIds = [],
  chunkIds = [],
  onConversationCreated,
} = {}) {
  const client = useQueryClient();
  const streaming = useSettings((state) => state.streaming);
  const overrides = useSettings((state) => state.overrides);
  const retrieval = useSettings((state) => state.retrievalPayload)();
  // The chat-model slot of the same overrides map; empty = server default.
  const model = overrides.model || null;
  // Which engine answers this question (gemini|ollama|offline). Sent with the
  // request so the picker can route to the OTHER provider than the server default
  // (e.g. Ollama while Gemini's key is expired) without touching the process default.
  const provider = overrides.provider || null;

  // Server transcript for this thread (undefined while loading, [] when empty).
  const cached = useConversationMessages(conversationId).data?.items;
  const [pending, setPending] = useState(null);
  const [phase, setPhase] = useState("idle"); // idle | preparing | searching | answering | error
  const [stageMessage, setStageMessage] = useState("");
  const [debug, setDebug] = useState(null); // per-stage timings from `sources`/`done`
  const [suggestions, setSuggestions] = useState([]);
  const abortRef = useRef(null);
  const abortTimerRef = useRef(null);
  const busyRef = useRef(false);
  const unmountedRef = useRef(false);
  const localIdRef = useRef(0);

  // Refs survive StrictMode's simulated unmount/remount in development, so a flag
  // that is only ever set to `true` would stay true forever after the double
  // mount and silently swallow every streaming update: the bubble would stay
  // empty until the whole answer landed at once, which is exactly the
  // "streaming does not work" report. Every mount therefore re-arms the flag;
  // the cleanup still covers real unmounts (route changes, tab close).
  //
  // The abort is deferred by a tick for the same reason: StrictMode tears the
  // effect down and re-runs it synchronously in development, so aborting in that
  // throwaway cleanup killed a question handed over via navigation (its `send`
  // had not issued the stream request yet). The immediate re-mount cancels the
  // timer; a real unmount lets it fire on the next tick.
  useEffect(() => {
    unmountedRef.current = false;
    if (abortTimerRef.current) {
      clearTimeout(abortTimerRef.current);
      abortTimerRef.current = null;
    }
    return () => {
      unmountedRef.current = true;
      abortTimerRef.current = setTimeout(() => {
        abortTimerRef.current = null;
        abortRef.current?.abort();
      }, 0);
    };
  }, []);

  const messages = useMemo(() => {
    const history = (cached ?? []).map(normaliseMessage);
    return pending ? [...history, normaliseMessage(pending)] : history;
  }, [cached, pending]);

  /** Merge both new rows into the thread's cache; create it if the thread is new. */
  const commit = useCallback(
    (threadId, { user, assistant }) => {
      if (!threadId) return false;
      client.setQueryData(queryKeys.messages(threadId), (previous) => {
        const items = previous?.items ? [...previous.items] : [];
        if (user) items.push(user);
        if (assistant) items.push(assistant);
        return { ...previous, items, count: items.length };
      });
      // Invalidate the *list* only. `["conversations"]` would prefix-match this
      // very key (queryKeys.messages) and the refetch would overwrite the rows
      // we just wrote, so the transcript would visibly reset mid-answer.
      client.invalidateQueries({ queryKey: queryKeys.conversations() });
      client.invalidateQueries({ queryKey: queryKeys.conversation(threadId) });
      return true;
    },
    [client],
  );

  const send = useCallback(
    async (rawText) => {
      const text = String(rawText ?? "").trim();
      if (!text) return null;
      // One answer at a time. Read from a ref, not from `pending` state: `retry()`
      // clears the errored bubble with setPending and calls send() in the same
      // tick, so a captured `pending` would still be truthy and silently swallow
      // the retry.
      if (busyRef.current) return null;
      busyRef.current = true;

      localIdRef.current += 1;
      const localId = `local-${localIdRef.current}`;
      const startedAt = Date.now();
      setSuggestions([]);
      setDebug(null);
      setPhase("preparing");
      setStageMessage("Sending your question");
      setPending({
        local_id: localId,
        role: "assistant",
        content: "",
        status: "streaming",
        created_at: new Date().toISOString(),
        sources: [],
        retrieval_meta: {},
        error: null,
        pending: true,
      });

      const userRow = {
        id: `${localId}-user`,
        role: "user",
        content: text,
        created_at: new Date().toISOString(),
        status: "complete",
        sources: [],
        token_count: Math.ceil(text.length / 4),
      };

      const controller = new AbortController();
      abortRef.current = controller;
      /** Whether the exchange reached the cache; see the `finally` block below. */
      let committed = false;
      /** Accumulated state; mutated in place and flushed on every frame. */
      const draft = { content: "", sources: [], retrieval: {}, threadId: conversationId, model: null, error: null, meta: {} };

      const flush = (patch = {}) => {
        if (unmountedRef.current) return;
        setPending((previous) => (previous ? { ...previous, ...patch } : previous));
      };

      const handleEvent = (event) => {
        switch (event.type) {
          case "status":
            if (event.stage === "preparing") setPhase("preparing");
            else if (event.stage === "retrieving") setPhase("searching");
            else setPhase("answering");
            setStageMessage(event.message ?? "");
            break;
          case "sources":
            draft.sources = event.sources ?? [];
            draft.retrieval = { ...(draft.retrieval ?? {}), ...(event.debug ?? {}) };
            setPhase("answering");
            flush({ sources: draft.sources, retrieval_meta: draft.retrieval });
            break;
          case "normalized":
            // The backend rewrites citation markers at the end (drops [7] when
            // only 5 sources exist); adopting the normalised text verbatim keeps
            // the final render identical to what was persisted.
            draft.content = event.content ?? draft.content;
            flush({ content: draft.content });
            break;
          case "token":
            draft.content += event.content ?? "";
            flush({ content: draft.content });
            break;
          case "meta":
            draft.threadId = event.conversation_id ?? draft.threadId;
            draft.model = event.model ?? draft.model;
            // The early meta frame is sent BEFORE the answer persists, so its
            // assistant_message_id is null; the real id rides the done frame.
            // Never overwrite a known id with that null (or vice versa).
            if (event.assistant_message_id) draft.meta.assistant_message_id = event.assistant_message_id;
            if (event.user_message_id) draft.meta.user_message_id = event.user_message_id;
            flush({ model: draft.model });
            break;
          case "error":
            draft.error = event.message ?? "Generation failed";
            setPhase("error");
            flush({ error: draft.error, status: "error" });
            break;
          case "done":
            draft.content = event.answer || draft.content;
            draft.error = event.error ?? draft.error;
            draft.threadId = event.conversation_id ?? draft.threadId;
            // The persisted ids arrive here (meta was sent pre-persist with nulls).
            // Adopting them keeps the committed bubble addressable by the API -
            // feedback, suggestions and export all key off the real message id.
            if (event.assistant_message_id) draft.meta.assistant_message_id = event.assistant_message_id;
            if (event.user_message_id) draft.meta.user_message_id = event.user_message_id;
            // The engine/model that answered, confirmed on completion (the bubble
            // header and the persisted row both read it, so it matches the body).
            draft.model = event.model ?? draft.model;
            draft.sources = event.sources?.length ? event.sources : draft.sources;
            draft.retrieval = {
              ...(draft.retrieval ?? {}),
              latency_ms: event.latency_ms,
              rewritten_query: event.rewritten_query,
              token_estimate: event.token_estimate,
            };
            if (event.debug) draft.retrieval = { ...draft.retrieval, ...event.debug };
            setPhase("idle");
            setStageMessage("");
            break;
          default:
            break; // forward-compatible: unknown frames are ignored, not fatal
        }
      };

      // A scratch chat (`/chat`) has no thread yet. Create it *before* the first
      // question so the exchange is persisted, the URL can adopt the id, and a
      // refresh shows the same transcript. If creation fails we still answer -
      // an unpersisted reply beats a red screen.
      let threadId = conversationId;
      if (!threadId) {
        try {
          const created = await conversationsApi.create({
            title: text.length > 60 ? `${text.slice(0, 57).trimEnd()}...` : text,
          });
          threadId = created.id;
        } catch {
          threadId = null;
        }
      }

      const body = {
        message: text,
        ...(threadId ? { conversation_id: threadId } : {}),
        // Chunk scope is more specific than document/collection scope: send only
        // it so the backend never has to guess. Document and collection scope are
        // both sent - the backend intersects them (a document scope inside a
        // collection scope is the normal "ask about these docs in this folder").
        ...(chunkIds.length
          ? { chunk_ids: chunkIds }
          : {
              ...(documentIds.length ? { document_ids: documentIds } : {}),
              ...(collectionIds.length ? { collection_ids: collectionIds } : {}),
            }),
        ...(retrieval ? { retrieval } : {}),
        // The engine + model picked in Settings, sent per request so switching is a
        // client-side choice: no backend restart, no .env edit. Omitted = server default.
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        include_sources: true,
        include_debug: true,
      };
      draft.threadId = threadId ?? null;

      try {
        if (streaming) {
          await streamChat(body, { onEvent: handleEvent, signal: controller.signal });
        } else {
          const response = await chatApi.ask(body);
          draft.content = response.answer ?? "";
          draft.sources = response.sources ?? [];
          draft.threadId = response.conversation_id ?? draft.threadId;
          draft.model = response.model ?? null;
          draft.retrieval = { ...(response.retrieval ?? {}), latency_ms: response.latency_ms, rewritten_query: response.rewritten_query };
          draft.meta = { assistant_message_id: response.assistant_message_id, user_message_id: response.user_message_id };
          setSuggestions(response.suggestions ?? []);
          flush({ content: draft.content, sources: draft.sources, retrieval_meta: draft.retrieval, model: draft.model });
        }

        const finishedAt = Date.now();
        // Adopt the persisted user id too, so both committed rows carry real
        // server ids (the optimistic rows start out with local-* placeholders).
        if (draft.meta.user_message_id) userRow.id = draft.meta.user_message_id;
        const assistantRow = {
          id: draft.meta.assistant_message_id ?? `${localId}-assistant`,
          conversation_id: draft.threadId,
          role: "assistant",
          content: draft.content,
          // A stream that ended on an error keeps status=error so the retry affordance
          // survives a reload, matching what the backend persisted.
          status: draft.error ? "error" : "complete",
          error_message: draft.error,
          model: draft.model,
          latency_ms: draft.retrieval.latency_ms ?? finishedAt - startedAt,
          token_count: Math.ceil(draft.content.length / 4),
          sources: draft.sources,
          retrieval_meta: draft.retrieval,
          created_at: new Date().toISOString(),
        };

        if (draft.error) {
          toast.error(draft.error);
          setPhase("error");
        }
        setDebug(draft.retrieval ?? null);
        // A brand-new thread must exist client-side before we point the URL at it.
        committed = commit(draft.threadId, { user: userRow, assistant: assistantRow });
        if (draft.threadId && draft.threadId !== conversationId) onConversationCreated?.(draft.threadId);
        return draft.threadId;
      } catch (error) {
        const aborted = error?.name === "AbortError" || controller.signal.aborted;
        if (aborted) {
          // Stop pressed: keep the partial text, mark it as such, and commit it -
          // a half answer with citations is more useful than a lost one.
          setPhase("idle");
          setStageMessage("");
          const partial = {
            id: draft.meta.assistant_message_id ?? `${localId}-assistant`,
            role: "assistant",
            content: draft.content || "(stopped before any output)",
            status: "complete",
            model: draft.model,
            sources: draft.sources,
            retrieval_meta: { ...(draft.retrieval ?? {}), stopped: true },
            created_at: new Date().toISOString(),
          };
          if (draft.content) {
            committed = commit(draft.threadId ?? conversationId, { user: userRow, assistant: partial });
          } else {
            // Nothing arrived yet: show the stopped state instead of leaving an
            // empty bubble that would keep rendering "Writing the answer" forever.
            flush({ content: partial.content, status: "complete", retrieval_meta: partial.retrieval_meta });
          }
          return draft.threadId ?? conversationId;
        }
        const message = error?.message ?? "The request failed";
        setPhase("error");
        setStageMessage("");
        flush({ content: draft.content, status: "error", error: message });
        toast.error(message);
        return null;
      } finally {
        abortRef.current = null;
        busyRef.current = false;
        // Normally the finished answer now lives in the cache, so the local
        // bubble is dropped. It has to *stay* in two cases: an error (so the user
        // can read the failure and hit Retry against the same question) and an
        // answer that was never persisted - if the thread could not be created
        // there is no cache to move it into, and clearing here would make the
        // reply vanish the moment the stream ends.
        const keep = !committed || draft.error;
        setPending((previous) =>
          previous && keep ? { ...previous, status: previous.status === "error" ? "error" : "complete", pending: false } : null,
        );
      }
    },
    [chunkIds, collectionIds, commit, conversationId, documentIds, model, provider, onConversationCreated, retrieval, streaming],
  );

  /** Stop streaming; keep what arrived. */
  const stop = useCallback(() => abortRef.current?.abort(), []);

  /** Re-send the question that produced the errored bubble. */
  const retry = useCallback(() => {
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    if (!lastUser?.content) return;
    setPending(null); // drop the errored bubble before re-asking
    void send(lastUser.content).catch(() => {});
  }, [messages, send]);

  /** Drop a local errored bubble (e.g. user clicks the X on it). */
  const dismissError = useCallback(() => {
    setPending(null);
    setPhase("idle");
    setStageMessage("");
  }, []);

  const isBusy = phase !== "idle" && phase !== "error";

  return {
    messages,
    pending,
    phase,
    stageMessage,
    debug,
    suggestions,
    isBusy,
    /** Ask without a thread (dashboard "try it" cards). */
    askStateless: useCallback(async (text) => chatApi.ask({ message: text, include_debug: true }), []),
    /** Create the thread up-front, e.g. when the user pins/renames before asking. */
    ensureConversation: useCallback(async () => {
      if (conversationId) return conversationId;
      const created = await conversationsApi.create({});
      client.invalidateQueries({ queryKey: queryKeys.conversations() });
      onConversationCreated?.(created.id);
      return created.id;
    }, [client, conversationId, onConversationCreated]),
    send,
    stop,
    retry,
    dismissError,
    overrides,
  };
}



