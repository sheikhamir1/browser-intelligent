/**
 * Developer cards (F-DEV-06 snippets, F-DEV-07 webhooks): snippet tabs swap
 * language/recipe and copy to clipboard; webhook rows render with toggle,
 * test and delete wired to the mocked mutations.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { ApiSnippetsCard, WebhooksCard } from "@/components/settings/DevCards.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const hooks = {
  data: {
    items: [
      {
        id: "w1",
        url: "http://127.0.0.1:9999/hook",
        events: ["document.saved", "embedding.completed"],
        secret: "topsecretvalue",
        enabled: true,
      },
    ],
    count: 1,
    event_types: ["document.saved", "embedding.completed", "embedding.failed", "document.deleted"],
  },
  createMutate: vi.fn(),
  updateMutate: vi.fn(),
  deleteMutate: vi.fn(),
  testMutate: vi.fn(),
};

vi.mock("@/hooks/queries.js", async () => {
  const actual = await vi.importActual("@/hooks/queries.js");
  return {
    ...actual,
    useWebhooks: () => ({ data: hooks.data, isLoading: false, isError: false, error: null, refetch: vi.fn() }),
    useCreateWebhook: () => ({ mutate: hooks.createMutate, isPending: false }),
    useUpdateWebhook: () => ({ mutate: hooks.updateMutate, isPending: false }),
    useDeleteWebhook: () => ({ mutate: hooks.deleteMutate, isPending: false }),
    useTestWebhook: () => ({ mutate: hooks.testMutate, isPending: false }),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  hooks.createMutate.mockImplementation((_payload, opts) =>
    opts?.onSuccess?.({ secret: "generated-secret" }),
  );
});

describe("WebhooksCard (F-DEV-07)", () => {
  it("lists subscriptions with events and a truncated secret", () => {
    renderWithProviders(<WebhooksCard />);
    expect(screen.getByText("http://127.0.0.1:9999/hook")).toBeInTheDocument();
    expect(screen.getAllByText("document.saved").length).toBeGreaterThan(0);
    expect(screen.getByText(/secret topsec/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Test$/ })).toBeInTheDocument();
  });

  it("adds a subscription with the picked events", async () => {
    renderWithProviders(<WebhooksCard />);
    await userEvent.type(screen.getByLabelText(/Webhook receiver URL/), "http://127.0.0.1:9999/other");
    await userEvent.click(screen.getByRole("button", { name: /Add webhook/ }));
    expect(hooks.createMutate).toHaveBeenCalledWith(
      expect.objectContaining({ url: "http://127.0.0.1:9999/other", events: expect.arrayContaining(["document.saved"]) }),
      expect.anything(),
    );
  });

  it("sends a test delivery from the row button", async () => {
    renderWithProviders(<WebhooksCard />);
    await userEvent.click(screen.getByRole("button", { name: /^Test$/ }));
    expect(hooks.testMutate).toHaveBeenCalledWith("w1");
  });
});

describe("ApiSnippetsCard (F-DEV-06)", () => {
  it("shows the curl recipe by default and switches language", async () => {
    renderWithProviders(<ApiSnippetsCard />);
    expect(screen.getByText(/curl -X POST .*\/api\/ingest\/url/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /Python/ }));
    expect(screen.getByText(/requests\.post/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /JavaScript/ }));
    expect(screen.getByText(/fetch\(/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: /PowerShell/ }));
    expect(screen.getByText(/Invoke-RestMethod -Method Post/)).toBeInTheDocument();
  });

  it("copies the visible snippet to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    renderWithProviders(<ApiSnippetsCard />);
    await userEvent.click(screen.getByRole("button", { name: /^Copy$/ }));
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining("/api/ingest/url"));
    expect(await screen.findByRole("button", { name: /^Copied$/ })).toBeInTheDocument();
  });

  it("recipe selector changes the endpoint being shown", async () => {
    renderWithProviders(<ApiSnippetsCard />);
    await userEvent.selectOptions(screen.getByLabelText(/API recipe/), "search");
    expect(screen.getByText(/\/api\/search/)).toBeInTheDocument();
  });
});
