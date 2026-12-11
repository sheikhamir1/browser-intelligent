/**
 * Chat stream state-machine tests.
 *
 * `fetch` is replaced by a small *router*: it inspects the URL and returns a fresh
 * Response per call (a Response body can only be read once, and this hook reads
 * two - the thread's messages and the stream). Frames are delivered through a real
 * `ReadableStream`, so the whole path is exercised: transport -> SSE parser ->
 * event reducer -> react-query cache -> rendered transcript.
 *
 * That is where the app's tricky behaviour lives: id adoption for brand-new
 * threads, partial answers kept on abort, and error bubbles that survive for
 * Retry. A unit test of the reducer alone would verify none of it.
 */
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { StrictMode, useEffect, useRef } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatStream } from "@/hooks/useChatStream.js";
import { createTestQueryClient, queryKeys } from "@/lib/queryClient.js";
import { useSettings } from "@/store/settingsStore.js";

const THREAD = "22222222-2222-4222-8222-222222222222";
const enc = new TextEncoder();

const frame = (type, payload) => `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A complete SSE body, one frame at a time. */
const sseResponse = (frames) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const text of frames) controller.enqueue(enc.encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/**
 * @param {{frames?: string[], streamNeverEnds?: boolean, chat?: object, create?: object|Error}} config
 */
function makeFetch({ frames = [], streamNeverEnds = false, chat, create } = {}) {
  const calls = [];
  const fetchMock = vi.fn(async (url, init = {}) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });

    if (url.includes("/messages")) return jsonResponse({ items: [], conversation: null, count: 0 });

    if (url.endsWith("/api/conversations") && init.method === "POST") {
      if (create instanceof Error) throw create;
      return jsonResponse(create ?? { id: THREAD, title: "thread", message_count: 0 }, 201);
    }

    if (url.endsWith("/api/chat/stream")) {
      // A real fetch rejects immediately when handed an already-aborted signal;
      // mirroring that is what lets the StrictMode regression test be honest.
      if (init.signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (!streamNeverEnds) return sseResponse(frames);
      // Streams one token and then stalls until the caller aborts, which is the
      // situation "Stop" exists for.
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(frames[0] ?? ""));
            init.signal?.addEventListener?.("abort", () => controller.error(new DOMException("aborted", "AbortError")));
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }

    if (url.endsWith("/api/chat")) return jsonResponse(chat ?? { answer: "ok", sources: [], conversation_id: THREAD });
    return jsonResponse({});
  });
  fetchMock.calls = calls;
  return fetchMock;
}

const streamCall = (fetchMock) => fetchMock.calls.find((call) => call.url.endsWith("/api/chat/stream"));

async function setup({ fetchMock, streaming = true, conversationId = null, documentIds = [], collectionIds = [], chunkIds = [] } = {}) {
  const client = createTestQueryClient();
  useSettings.setState({ streaming });
  if (fetchMock) vi.stubGlobal("fetch", fetchMock);

  const created = [];
  const wrapper = ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(
    () => useChatStream({ conversationId, documentIds, collectionIds, chunkIds, onConversationCreated: (id) => created.push(id) }),
    { wrapper },
  );

  // Let the thread's first load settle before interacting: that is what the UI
  // does (the skeleton is on screen), and otherwise the load's response can land
  // after the commit and replace it.
  if (conversationId) await waitFor(() => expect(client.getQueryData(queryKeys.messages(conversationId))).toBeDefined());

  return { ...hook, client, created, wrapper };
}

beforeEach(() => {
  useSettings.setState({ overrides: {}, streaming: true });
});

describe("useChatStream", () => {
  it("streams tokens into one bubble and writes both messages to the cache", async () => {
    const fetchMock = makeFetch({
      frames: [
        frame("status", { stage: "preparing", message: "Loading conversation" }),
        frame("status", { stage: "retrieving", message: "Searching 1 matched passages", strategy: "hybrid" }),
        frame("sources", {
          sources: [{ citation: 1, document_id: "d1", chunk_index: 0, title: "T", url: "https://e.com", snippet: "s", similarity: 0.5 }],
          debug: { timing_ms: { total_ms: 12 } },
        }),
        frame("meta", { conversation_id: THREAD, user_message_id: "u1", assistant_message_id: "a1", model: "gemini-2.5-flash" }),
        frame("token", { content: "Chunking " }),
        frame("token", { content: "splits on [1]." }),
        frame("done", { answer: "Chunking splits on [1].", conversation_id: THREAD, assistant_message_id: "a1", latency_ms: 900, sources: [], error: null }),
      ],
    });

    const { result, client } = await setup({ fetchMock, conversationId: THREAD });
    await act(async () => {
      await result.current.send("how does it split?");
    });

    const call = streamCall(fetchMock);
    expect(call.url).toBe("/api/chat/stream");
    expect(call.init.method).toBe("POST");
    expect(call.body).toMatchObject({ message: "how does it split?", conversation_id: THREAD, include_debug: true });

    // The cached answer is the server-normalised text (from `done`), not the raw
    // concatenation, and both rows land in the thread's cache with server ids.
    const cached = client.getQueryData(queryKeys.messages(THREAD));
    expect(cached.items.map((item) => item.role)).toEqual(["user", "assistant"]);
    expect(cached.items[1]).toMatchObject({ id: "a1", content: "Chunking splits on [1].", status: "complete" });
    expect(cached.items[1].sources).toHaveLength(1);
    expect(result.current.phase).toBe("idle");
    expect(result.current.isBusy).toBe(false);
    expect(result.current.messages).toHaveLength(2);
  });

  it("adopts persisted ids from done when the early meta frame has nulls", async () => {
    // Regression (found via live feedback 422s): the backend sends meta BEFORE
    // persisting (assistant_message_id null) and the real ids on done. The
    // committed rows must carry the done ids, not local-* placeholders -
    // feedback/suggestions/export key off the real message id.
    const fetchMock = makeFetch({
      frames: [
        frame("meta", { conversation_id: THREAD, user_message_id: null, assistant_message_id: null, model: "gemini-2.5-flash" }),
        frame("token", { content: "Chunking splits on headings." }),
        frame("done", {
          answer: "Chunking splits on headings.",
          conversation_id: THREAD,
          user_message_id: "u9",
          assistant_message_id: "a9",
          latency_ms: 800,
          sources: [],
          error: null,
        }),
      ],
    });

    const { result, client } = await setup({ fetchMock, conversationId: THREAD });
    await act(async () => {
      await result.current.send("how does it split?");
    });

    const cached = client.getQueryData(queryKeys.messages(THREAD));
    expect(cached.items.map((item) => item.id)).toEqual(["u9", "a9"]);
  });

  it("creates a conversation for a scratch chat and reports the new id", async () => {
    const fetchMock = makeFetch({
      frames: [frame("meta", { conversation_id: THREAD, assistant_message_id: "a1" }), frame("token", { content: "Hi." }), frame("done", { answer: "Hi.", conversation_id: THREAD, sources: [] })],
    });

    const { result, created } = await setup({ fetchMock, conversationId: null });
    await act(async () => {
      await result.current.send("hello");
    });

    const createCall = fetchMock.calls.find((call) => call.url.endsWith("/api/conversations"));
    expect(createCall.body.title).toBe("hello");
    expect(created).toEqual([THREAD]);
    // The question must then be sent *into* that thread, or the history is lost.
    expect(streamCall(fetchMock).body.conversation_id).toBe(THREAD);
  });

  it("keeps asking even if the thread cannot be created", async () => {
    const fetchMock = makeFetch({
      create: new Error("database unavailable"),
      frames: [frame("token", { content: "Answered anyway." }), frame("done", { answer: "Answered anyway.", sources: [] })],
    });

    const { result, created } = await setup({ fetchMock, conversationId: null });
    await act(async () => {
      await result.current.send("hello");
    });

    expect(created).toEqual([]);
    expect(result.current.messages.at(-1).content).toBe("Answered anyway.");
    expect(result.current.phase).not.toBe("error");
  });

  it("sends retrieval overrides and the document scope it was given", async () => {
    useSettings.setState({ overrides: { top_k: 11, hybrid: false, temperature: 0.6, system_prompt: "be brief" } });
    const fetchMock = makeFetch({ frames: [frame("done", { answer: "ok", conversation_id: THREAD })] });

    const { result } = await setup({ fetchMock, conversationId: THREAD, documentIds: ["doc-a", "doc-b"] });
    await act(async () => {
      await result.current.send("scoped?");
    });

    const body = streamCall(fetchMock).body;
    // Generation-only keys belong on the conversation, not on ChatRequest.retrieval.
    // adaptive_routing rides along so the Settings toggle applies per request.
    expect(body.retrieval).toEqual({ top_k: 11, hybrid: false, adaptive_routing: true });
    expect(body.document_ids).toEqual(["doc-a", "doc-b"]);
  });

  it("sends collection_ids alongside the document scope", async () => {
    const fetchMock = makeFetch({ frames: [frame("done", { answer: "ok", conversation_id: THREAD })] });

    const { result } = await setup({
      fetchMock,
      conversationId: THREAD,
      documentIds: ["doc-a"],
      collectionIds: ["c-alpha", "c-beta"],
    });
    await act(async () => {
      await result.current.send("scoped?");
    });

    const body = streamCall(fetchMock).body;
    // Document and collection scope are both sent: the backend intersects them,
    // so "ask these docs inside this collection" is a normal request.
    expect(body.document_ids).toEqual(["doc-a"]);
    expect(body.collection_ids).toEqual(["c-alpha", "c-beta"]);
  });

  it("chunk scope wins over both weaker scopes", async () => {
    const fetchMock = makeFetch({ frames: [frame("done", { answer: "ok", conversation_id: THREAD })] });

    const { result } = await setup({
      fetchMock,
      conversationId: THREAD,
      documentIds: ["doc-a"],
      collectionIds: ["c-alpha"],
      chunkIds: ["chunk-1"],
    });
    await act(async () => {
      await result.current.send("only these?");
    });

    const body = streamCall(fetchMock).body;
    expect(body.chunk_ids).toEqual(["chunk-1"]);
    expect(body.document_ids).toBeUndefined();
    expect(body.collection_ids).toBeUndefined();
  });

  it("sends chunk_ids and never document_ids when exact chunks are selected", async () => {
    const fetchMock = makeFetch({ frames: [frame("done", { answer: "ok", conversation_id: THREAD })] });

    // Both are passed on purpose: chunk scope is more specific and must win, so the
    // backend is never asked to apply two different scopes at once.
    const { result } = await setup({
      fetchMock,
      conversationId: THREAD,
      documentIds: ["doc-a"],
      chunkIds: ["chunk-1", "chunk-2"],
    });
    await act(async () => {
      await result.current.send("only these?");
    });

    const body = streamCall(fetchMock).body;
    expect(body.chunk_ids).toEqual(["chunk-1", "chunk-2"]);
    expect(body.document_ids).toBeUndefined();
  });

  it("keeps an errored bubble with the question so Retry can re-send it", async () => {
    let fetchMock = makeFetch({
      frames: [
        frame("meta", { conversation_id: THREAD, assistant_message_id: "a1" }),
        frame("token", { content: "Partial answer." }),
        frame("error", { code: "generation_failed", message: "upstream 429 from the model" }),
        frame("done", { answer: "Partial answer.", conversation_id: THREAD, error: "upstream 429 from the model", sources: [] }),
      ],
    });

    const { result, client } = await setup({ fetchMock, conversationId: THREAD });
    await act(async () => {
      await result.current.send("why did it fail?");
    });

    const last = client.getQueryData(queryKeys.messages(THREAD)).items.at(-1);
    expect(last).toMatchObject({ status: "error", content: "Partial answer.", error_message: "upstream 429 from the model" });
    // The pending bubble stays so the failure is visible inline...
    expect(result.current.messages.at(-1).error_message).toContain("429");

    // ...and Retry re-asks the same question rather than losing it.
    fetchMock = makeFetch({ frames: [frame("done", { answer: "Recovered.", conversation_id: THREAD })] });
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => {
      result.current.retry();
    });
    await waitFor(() => expect(streamCall(fetchMock)?.body.message).toBe("why did it fail?"));
    await waitFor(() => expect(result.current.messages.at(-1).content).toBe("Recovered."));
  });

  it("stops on abort but keeps the partial text", async () => {
    const fetchMock = makeFetch({ streamNeverEnds: true, frames: [frame("token", { content: "Half an answer" })] });

    const { result, client } = await setup({ fetchMock, conversationId: THREAD });
    let done;
    act(() => {
      done = result.current.send("tell me a story");
    });
    await waitFor(() => expect(result.current.messages.at(-1).content).toContain("Half an answer"));

    act(() => result.current.stop());
    await act(async () => {
      await done;
    });

    expect(result.current.isBusy).toBe(false);
    const cached = client.getQueryData(queryKeys.messages(THREAD));
    expect(cached.items.at(-1).content).toContain("Half an answer");
    expect(cached.items.at(-1).retrieval_meta.stopped).toBe(true);
  });

  it("survives StrictMode's simulated remount for a question handed over on mount", async () => {
    const fetchMock = makeFetch({
      frames: [
        frame("meta", { conversation_id: THREAD, assistant_message_id: "a1" }),
        frame("token", { content: "Hand-off works." }),
        frame("done", { answer: "Hand-off works.", conversation_id: THREAD, sources: [] }),
      ],
    });
    vi.stubGlobal("fetch", fetchMock);
    useSettings.setState({ streaming: true });
    // No thread observer exists for a scratch chat, so keep the cache around
    // past the commit with a non-zero gcTime (the test client's default is 0).
    const client = createTestQueryClient({ queries: { gcTime: Infinity } });

    function HandOff() {
      const stream = useChatStream({ conversationId: null });
      const fired = useRef(false);
      useEffect(() => {
        if (fired.current) return;
        fired.current = true;
        void stream.send("What does this document say?");
        // eslint-disable-next-line react-hooks/exhaustive-deps -- mirrors the page's one-shot hand-off
      }, []);
      return <output data-testid="phase">{stream.phase}</output>;
    }

    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <HandOff />
        </QueryClientProvider>
      </StrictMode>,
    );

    // Before the fix the StrictMode cleanup aborted the controller in the same
    // tick, so the stream request was never issued (or was issued aborted).
    await waitFor(() => expect(streamCall(fetchMock)).toBeTruthy());
    expect(streamCall(fetchMock).init.signal.aborted).toBe(false);
    await waitFor(() => expect(client.getQueryData(queryKeys.messages(THREAD))?.items?.at(-1)?.content).toBe("Hand-off works."));
  });

  it("uses the single-request endpoint when streaming is turned off", async () => {
    const fetchMock = makeFetch({
      chat: {
        answer: "Non-streamed.",
        sources: [{ citation: 1, document_id: "d1", title: "T", url: "u", snippet: "s", similarity: 0.4 }],
        conversation_id: THREAD,
        assistant_message_id: "a9",
        user_message_id: "u9",
        model: "gemini-2.5-flash",
        latency_ms: 2100,
        suggestions: ["Why?"],
        retrieval: { strategy: "hybrid" },
        grounded: true,
      },
    });

    const { result, client } = await setup({ fetchMock, conversationId: THREAD, streaming: false });
    await act(async () => {
      await result.current.send("no tokens please");
    });

    expect(fetchMock.calls.some((call) => call.url.endsWith("/api/chat"))).toBe(true);
    expect(client.getQueryData(queryKeys.messages(THREAD)).items.at(-1)).toMatchObject({ id: "a9", content: "Non-streamed." });
    expect(result.current.suggestions).toEqual(["Why?"]);
  });

  it("surfaces a transport failure on the bubble instead of an unhandled rejection", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url.includes("/messages")) return jsonResponse({ items: [], conversation: null, count: 0 });
      throw new TypeError("Failed to fetch");
    });

    const { result } = await setup({ fetchMock, conversationId: THREAD });
    await act(async () => {
      await result.current.send("anything");
    });

    expect(result.current.phase).toBe("error");
    expect(result.current.messages.at(-1).error_message).toMatch(/Failed to fetch/);
  });

  it("ignores events it does not know (a newer backend must not break this client)", async () => {
    const fetchMock = makeFetch({
      frames: [frame("hype_event", { whatever: true }), frame("token", { content: "Still fine." }), frame("done", { answer: "Still fine.", conversation_id: THREAD })],
    });
    const { result } = await setup({ fetchMock, conversationId: THREAD });

    await act(async () => {
      await result.current.send("?");
    });
    expect(result.current.messages.at(-1).content).toBe("Still fine.");
  });
});
