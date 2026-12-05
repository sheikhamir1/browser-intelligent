/**
 * ChatPage state test (U-UX-03).
 *
 * A conversation that fails to load (deleted elsewhere, backend down mid-session)
 * must say so with a retry — not silently render the empty scratch-chat
 * starters as if the thread simply had no messages.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";

import ChatPage from "@/pages/ChatPage.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    conversationsApi: {
      ...actual.conversationsApi,
      list: vi.fn(),
      get: vi.fn(),
      messages: vi.fn(),
    },
    documentsApi: { ...actual.documentsApi, list: vi.fn() },
    healthApi: {
      ...actual.healthApi,
      check: vi.fn(async () => ({ status: "ok", checks: {} })),
      config: vi.fn(async () => ({
        limits: { max_message_chars: 8000 },
        retrieval: {},
        providers: { chat: { provider: "ollama", model: "llama3.2:1b" } },
      })),
    },
  };
});

beforeAll(() => {
  // jsdom has no layout scrolling; ChatWindow scrolls its thread on mount.
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.mocked(api.conversationsApi.list).mockResolvedValue({ items: [], total: 0 });
  vi.mocked(api.conversationsApi.messages).mockResolvedValue({ items: [], count: 0 });
  vi.mocked(api.documentsApi.list).mockResolvedValue({ items: [], total: 0 });
});

describe("ChatPage", () => {
  it("shows an error state with retry when the conversation fails to load", async () => {
    vi.mocked(api.conversationsApi.get).mockRejectedValue(new Error("404 not found"));
    const user = userEvent.setup();
    renderWithProviders(
      <Routes>
        <Route path="/c/:id" element={<ChatPage />} />
      </Routes>,
      { route: "/c/missing-thread" },
    );

    expect(await screen.findByText(/Could not load this conversation/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Try again/i }));
    await waitFor(() => expect(api.conversationsApi.get).toHaveBeenCalledTimes(2));
  });
});
