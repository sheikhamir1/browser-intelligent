/**
 * Test render helper.
 *
 * Every component in this tree expects at least a QueryClientProvider, a Router
 * and a TooltipProvider; repeating those four wrappers in 12 test files is how
 * tests end up asserting different wiring. One helper, one fresh client per test
 * (no cache bleed between cases), and the ability to seed the cache - which is
 * how we test the library table without a network layer at all.
 */
import { render } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";

import { createTestQueryClient } from "@/lib/queryClient.js";
import { TooltipProvider } from "@/components/ui/Overlays.jsx";

/**
 * @param {React.ReactElement} ui
 * @param {{route?: string, client?: ReturnType<typeof createTestQueryClient>,
 *          seed?: Array<[any, any]>}} options
 */
export function renderWithProviders(ui, { route = "/", client, seed = [] } = {}) {
  const queryClient = client ?? createTestQueryClient();
  for (const [key, data] of seed) queryClient.setQueryData(key, data);

  const result = render(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={0} skipDelayDuration={0}>
        <MemoryRouter initialEntries={[route]}>{ui}</MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
    // `container` is needed by a couple of tests that inspect the <html> class.
    {},
  );
  return { ...result, queryClient };
}

/** Minimal document row shaped like `GET /api/documents`' items. */
export function makeDocument(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    url: "https://example.com/post",
    normalized_url: "https://example.com/post",
    title: "Example post",
    description: null,
    site_name: "Example",
    author: null,
    language: "en",
    source: "extension",
    ingestion_status: "embedded",
    error_message: null,
    chunk_count: 12,
    word_count: 3400,
    char_count: 19000,
    reading_minutes: 14,
    tags: ["research"],
    created_at: "2026-09-28T10:00:00Z",
    updated_at: "2026-09-28T10:05:00Z",
    job: { id: "job-1", status: "completed", total_chunks: 12, embedded_chunks: 12, failed_chunks: 0, percent: 100 },
    extraction_stats: { blocks: 42, prepared_ms: 12.4 },
    metadata: {},
    ...overrides,
  };
}

/** Minimal conversation shaped like ConversationResponse. */
export function makeConversation(overrides = {}) {
  return {
    id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    title: "Why is my recall low?",
    preview: "Because the chunker ...",
    status: "active",
    pinned: false,
    model: "gemini-2.5-flash",
    temperature: 0.2,
    max_tokens: 2048,
    top_p: 0.95,
    system_prompt: null,
    retrieval_overrides: {},
    message_count: 2,
    last_message_at: "2026-09-28T10:00:00Z",
    created_at: "2026-09-28T09:00:00Z",
    updated_at: "2026-09-28T10:00:00Z",
    ...overrides,
  };
}

/** Minimal assistant message shaped like MessageResponse. */
export function makeMessage(overrides = {}) {
  return {
    id: "mmmmmmmm-0000-4000-8000-000000000001",
    conversation_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    role: "assistant",
    content: "The chunker splits on headings first [1].",
    status: "complete",
    model: "gemini-2.5-flash",
    created_at: "2026-09-28T10:00:00Z",
    latency_ms: 1200,
    token_count: 128,
    sources: [],
    retrieval_meta: {},
    error_message: null,
    ...overrides,
  };
}
