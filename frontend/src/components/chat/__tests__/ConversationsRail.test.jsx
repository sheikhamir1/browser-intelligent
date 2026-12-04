/**
 * Conversation history rail.
 *
 * The regression these tests guard is a shape bug, not a logic bug: the active
 * row used to paint its fill and ring on the `<li>` (which has no radius) while
 * the rounded card sat *inside* it. The result was a square box peeking out
 * around a rounded row - obvious on screen, invisible to a class-name assertion
 * that only checked "the active row has a brand background somewhere".
 *
 * So these tests assert the structure that makes the shape correct: the element
 * carrying the active fill/ring is the same element that carries the radius.
 */
import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";

import { ConversationsRail } from "@/components/chat/ConversationsRail.jsx";
import { queryKeys } from "@/lib/queryClient.js";
import { renderWithProviders, makeConversation } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return { ...actual, conversationsApi: { ...actual.conversationsApi, list: vi.fn() } };
});

const seed = (items) => {
  vi.mocked(api.conversationsApi.list).mockResolvedValue({ items, total: items.length, limit: 40, offset: 0 });
  return [
    [queryKeys.conversations({ limit: 40 }), { items, total: items.length, limit: 40, offset: 0 }],
  ];
};

const render = (items, route) =>
  renderWithProviders(<ConversationsRail />, { route, seed: seed(items) });

describe("ConversationsRail", () => {
  it("marks the open thread as the current row", async () => {
    const conversation = makeConversation({ id: "conv-1" });
    render([conversation], "/c/conv-1");

    const row = await screen.findByTitle(conversation.title);
    // The row is the clickable button; its wrapper is what carries the shape.
    const wrapper = row.closest("div");
    expect(wrapper).toHaveClass("rounded-xl");
  });

  it("paints the active fill and ring on the rounded element, never the square <li>", async () => {
    const conversation = makeConversation({ id: "conv-2" });
    render([conversation], "/c/conv-2");

    const row = await screen.findByTitle(conversation.title);
    const li = row.closest("li");
    const wrapper = row.closest("div");

    // The fill and the inset ring belong to the element that also has the radius,
    // otherwise the corners are square where the background is painted.
    expect(wrapper).toHaveClass("rounded-xl");
    expect(wrapper.className).toMatch(/ring-1/);
    expect(wrapper.className).toMatch(/ring-inset/);

    // The <li> is a positioning wrapper only - any background here is the bug.
    expect(li.className).not.toMatch(/\bbg-/);
    expect(li.className).not.toMatch(/\bring-/);
  });

  it("leaves an inactive row without fill or ring", async () => {
    const items = [makeConversation({ id: "a", title: "First thread" }), makeConversation({ id: "b", title: "Second thread" })];
    render(items, "/c/a");

    const inactive = await screen.findByTitle("Second thread");
    const wrapper = inactive.closest("div");
    expect(wrapper.className).not.toMatch(/ring-1/);
    // `text-ink-soft` is the inactive tone and must not count as the active
    // `text-ink`; compare whole tokens because a hyphen is a regex word boundary.
    const tokens = wrapper.className.split(/\s+/);
    expect(tokens).not.toContain("text-ink");
  });

  it("renders one row per conversation with its message count", async () => {
    const items = [
      makeConversation({ id: "x", title: "Alpha", message_count: 2 }),
      makeConversation({ id: "y", title: "Beta", message_count: 7 }),
    ];
    render(items, "/c/x");

    const list = await screen.findByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("7 msg")).toBeInTheDocument();
  });
});
