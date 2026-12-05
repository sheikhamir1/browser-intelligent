/**
 * First-run onboarding tests (U-UX-01).
 *
 * Pins the user-visible contract: an empty, never-dismissed install auto-opens
 * the guide; dismissal is remembered (localStorage); the four steps run on the
 * real systems (health check, provider switch, inline save, chat hand-off).
 * The API module is mocked at the boundary, like the palette tests.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";

import { OnboardingWizard } from "@/components/onboarding/OnboardingWizard.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import { ONBOARDING_DISMISSED_KEY, useOnboardingStore } from "@/store/uiStore.js";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return {
    ...actual,
    healthApi: { check: vi.fn(), config: vi.fn() },
    providersApi: { get: vi.fn(), set: vi.fn(), models: vi.fn() },
    documentsApi: { summary: vi.fn(), list: vi.fn() },
    ingestApi: { url: vi.fn() },
  };
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="loc">{location.pathname}</div>;
}

function mockApis() {
  vi.mocked(api.healthApi.check).mockResolvedValue({
    status: "ok",
    checks: {
      database: { ok: true, detail: "pgvector ok" },
      embeddings: { ok: true, model: "bge-m3", detail: "embed ok" },
      llm: { ok: true, model: "llama3.2:1b", detail: "reply=OK" },
    },
  });
  vi.mocked(api.providersApi.get).mockResolvedValue({
    chat: { provider: "ollama", model: "llama3.2:1b" },
    embedding: { provider: "ollama", model: "bge-m3" },
  });
  vi.mocked(api.providersApi.set).mockResolvedValue({
    chat: { provider: "gemini", model: "gemini-3.1-flash-lite" },
    embedding: { provider: "ollama", model: "bge-m3" },
    warnings: [],
  });
  vi.mocked(api.documentsApi.summary).mockResolvedValue({ documents: 0, chunks: 0, chunks_embedded: 0 });
  vi.mocked(api.ingestApi.url).mockResolvedValue({ job_id: "job-1", status: "queued" });
}

const render = () =>
  renderWithProviders(
    <>
      <OnboardingWizard />
      <LocationProbe />
    </>,
    { route: "/" },
  );

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useOnboardingStore.setState({ open: false });
  mockApis();
});

describe("OnboardingWizard", () => {
  it("auto-opens for an empty library and shows the connection check", async () => {
    render();

    expect(await screen.findByRole("heading", { name: "Connection" })).toBeInTheDocument();
    expect(await screen.findByText("Database (Postgres + pgvector)")).toBeInTheDocument();
    expect(screen.getByText(/Step 1 of 4/)).toBeInTheDocument();
  });

  it("never auto-opens again once dismissed", async () => {
    localStorage.setItem(ONBOARDING_DISMISSED_KEY, "1");
    render();

    await waitFor(() => expect(api.documentsApi.summary).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Connection" })).not.toBeInTheDocument();
  });

  it("runs the full flow: apply provider, save a page, ask in Chat", async () => {
    const user = userEvent.setup();
    render();

    await screen.findByRole("heading", { name: "Connection" });
    await user.click(screen.getByRole("button", { name: "Continue" }));

    // Provider step: choose Gemini and apply for real.
    expect(await screen.findByRole("heading", { name: "Provider" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Gemini \(cloud\)/ }));
    await user.click(screen.getByRole("button", { name: "Apply & continue" }));
    expect(api.providersApi.set).toHaveBeenCalledWith(
      expect.objectContaining({ llm_provider: "gemini" }),
      expect.anything(),
    );

    // Save step: inline ingest counts toward the 3-page goal.
    expect(await screen.findByRole("heading", { name: "Save pages" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Page URL"), "https://example.com/article");
    await user.click(screen.getByRole("button", { name: "Save page" }));
    expect(await screen.findByText("1 of 3 saved in setup")).toBeInTheDocument();
    expect(api.ingestApi.url).toHaveBeenCalledWith({ url: "https://example.com/article" });

    // Ask step: hands off to Chat and remembers dismissal.
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByRole("heading", { name: "First question" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Ask in Chat/ }));

    await waitFor(() => expect(screen.getByTestId("loc")).toHaveTextContent("/chat"));
    expect(localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe("1");
  });

  it("Skip setup dismisses without applying anything", async () => {
    const user = userEvent.setup();
    render();

    await screen.findByRole("heading", { name: "Connection" });
    await user.click(screen.getByRole("button", { name: "Skip setup" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Connection" })).not.toBeInTheDocument());
    expect(localStorage.getItem(ONBOARDING_DISMISSED_KEY)).toBe("1");
    expect(api.providersApi.set).not.toHaveBeenCalled();
  });
});
