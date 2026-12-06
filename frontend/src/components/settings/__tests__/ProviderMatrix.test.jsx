/**
 * ProviderMatrix tests.
 *
 * Two layers are worth pinning here:
 *
 * 1. `buildPatch`, because it decides what "Apply" sends. A wrong diff either
 *    rewrites settings the user never touched or silently drops the one they did
 *    change - both of which look like a backend bug from the outside.
 * 2. The rendered status + re-index banner, because those are the only places a
 *    user learns that (a) the daemon is unreachable and (b) their corpus is now
 *    mixed. Both states are invisible in the answer quality until retrieval
 *    quietly degrades, so the UI has to say them out loud.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { ProviderMatrix, buildPatch, suggestionsFor } from "@/components/settings/ProviderMatrix.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const { hooks } = vi.hoisted(() => ({
  hooks: {
    data: {
      chat: {
        provider: "ollama",
        model: "llama3.1:8b",
        fast_model: "llama3.2:1b",
        base_url: "http://127.0.0.1:11434",
        reachable: false,
        model_installed: null,
        installed_models: ["llama3.1:8b", "llama3.2:1b", "nomic-embed-text"],
        detail: "Cannot reach Ollama at http://127.0.0.1:11434: ConnectError",
      },
      embedding: {
        provider: "ollama",
        model: "nomic-embed-text",
        dimension: 768,
        reachable: false,
        prefixes: true,
        detail: "Cannot reach Ollama at http://127.0.0.1:11434: ConnectError",
      },
      corpus: {
        active_space: "ollama:nomic-embed-text@768d#pfx",
        documents: 5,
        current: 1,
        stale: 4,
        unknown: 0,
        spaces: { "ollama:nomic-embed-text@768d#pfx": 1, "gemini:gemini-embedding-001@768d": 4 },
      },
      reindex_recommended: true,
    },
    mutateAsync: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("@/hooks/queries.js", async () => {
  // The real module is still needed for `errorMessage`, which the component imports
  // from the same file as the two hooks we are replacing.
  const actual = await vi.importActual("@/hooks/queries.js");
  return {
    ...actual,
    useProviders: () => ({
      data: hooks.data,
      isLoading: hooks.isLoading ?? false,
      isError: hooks.isError ?? false,
      error: hooks.error ?? null,
      isFetching: false,
      refetch: hooks.refetch ?? vi.fn(),
    }),
    useSwitchProviders: () => ({ mutateAsync: hooks.mutateAsync, isPending: false }),
  };
});

const render = () => renderWithProviders(<ProviderMatrix />);

describe("buildPatch", () => {
  it("sends nothing when the draft still matches the server", () => {
    const draft = { llm: "ollama", embedding: "ollama", llmModel: "llama3.1:8b", fastModel: "llama3.2:1b", embeddingModel: "nomic-embed-text", ollamaBaseUrl: "http://127.0.0.1:11434" };
    expect(buildPatch(hooks.data, draft)).toEqual({});
  });

  it("sends only the arm that moved", () => {
    const draft = { llm: "gemini", embedding: "ollama", llmModel: "llama3.1:8b", fastModel: "llama3.2:1b", embeddingModel: "nomic-embed-text", ollamaBaseUrl: "http://127.0.0.1:11434" };
    expect(buildPatch(hooks.data, draft)).toEqual({ llm_provider: "gemini" });
  });

  it("sends an explicit empty fast model to clear the override", () => {
    // "" is meaningful: it means "reuse the chat model", so it must not be dropped
    // from the diff as if it were an untouched field.
    const draft = { llm: "ollama", embedding: "ollama", llmModel: "llama3.1:8b", fastModel: "", embeddingModel: "nomic-embed-text" };
    expect(buildPatch(hooks.data, draft)).toEqual({ ollama: { fast_model: "" } });
  });

  it("nests changed model names under `ollama` and omits unchanged ones", () => {
    const draft = { llm: "ollama", embedding: "ollama", llmModel: "qwen3:4b", fastModel: "", embeddingModel: "nomic-embed-text", ollamaBaseUrl: "http://127.0.0.1:11434" };
    expect(buildPatch(hooks.data, draft)).toEqual({ ollama: { llm_model: "qwen3:4b", fast_model: "" } });
  });

  it("never sends Ollama fields when neither arm is local", () => {
    const draft = { llm: "gemini", embedding: "gemini", llmModel: "leftover", embeddingModel: "leftover" };
    expect(buildPatch(hooks.data, draft)).toEqual({ llm_provider: "gemini", embedding_provider: "gemini" });
  });

  it("is inert with no data (first render, query in flight)", () => {
    expect(buildPatch(undefined, { llm: "ollama" })).toEqual({});
  });

  it("sends the Gemini chat model when it actually changed", () => {
    const draft = {
      llm: "gemini",
      embedding: "ollama",
      geminiModel: "gemini-3.5-flash-lite",
      geminiCurrent: "gemini-3.1-flash-lite",
    };
    expect(buildPatch(hooks.data, draft)).toEqual({
      llm_provider: "gemini",
      gemini_llm_model: "gemini-3.5-flash-lite",
    });
  });

  it("omits the Gemini model when it matches the current one", () => {
    const draft = {
      llm: "gemini",
      embedding: "ollama",
      geminiModel: "gemini-3.1-flash-lite",
      geminiCurrent: "gemini-3.1-flash-lite",
    };
    expect(buildPatch(hooks.data, draft)).toEqual({ llm_provider: "gemini" });
  });
});

describe("suggestionsFor", () => {
  it("splits embedding models out of the daemon listing", () => {
    const models = ["llama3.1:8b", "nomic-embed-text", "llama3.2:1b", "mxbai-embed-large"];
    expect(suggestionsFor(models, "chat")).toEqual(["llama3.1:8b", "llama3.2:1b"]);
    expect(suggestionsFor(models, "embedding")).toEqual(["nomic-embed-text", "mxbai-embed-large"]);
  });

  it("falls back to the whole list when a daemon only has one kind", () => {
    expect(suggestionsFor(["llama3.1:8b"], "embedding")).toEqual(["llama3.1:8b"]);
    expect(suggestionsFor(["nomic-embed-text"], "chat")).toEqual(["nomic-embed-text"]);
  });
});

describe("<ProviderMatrix />", () => {
  beforeEach(() => {
    hooks.isLoading = false;
    hooks.isError = false;
    hooks.error = null;
    hooks.refetch = vi.fn();
  });

  it("names both arms and shows the daemon's own words when it is unreachable", () => {
    render();
    expect(screen.getByText(/ollama · llama3.1:8b/i)).toBeInTheDocument();
    expect(screen.getByText(/ollama · nomic-embed-text · 768d/i)).toBeInTheDocument();
    // The probe's message is surfaced verbatim - it is the actionable part.
    expect(screen.getAllByText(/Cannot reach Ollama/i).length).toBeGreaterThan(0);
  });

  it("reports the vector space and the mixed corpus", () => {
    render();
    expect(screen.getByText(/ollama:nomic-embed-text@768d#pfx/)).toBeInTheDocument();
    // The counts sit inside <strong> elements, so match the contiguous sentences
    // rather than a whole paragraph (getByText does not cross element boundaries).
    expect(screen.getByText(/documents indexed with it/i)).toBeInTheDocument();
    expect(screen.getByText(/documents were embedded with a different model/i)).toBeInTheDocument();
  });

  it("lists installed models per field and marks a pending change", () => {
    render();
    expect(screen.getByText("Chat models installed on the daemon")).toBeInTheDocument();
    expect(screen.getByText("Embedding models on the daemon")).toBeInTheDocument();
    expect(screen.queryByText(/change(s)? pending/i)).not.toBeInTheDocument();

    // Picking a different chat model is a real change: the button lights up and the
    // Apply body carries exactly that one field.
    const chip = screen.getAllByRole("button").find((element) => element.textContent === "llama3.2:1b");
    fireEvent.click(chip);
    expect(screen.getByText(/1 change pending/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Apply to this process/i }));
    expect(hooks.mutateAsync).toHaveBeenCalledWith({ patch: { ollama: { llm_model: "llama3.2:1b" } }, requireReady: true });
  });

  it("keeps the switch strict by default so a bad model name is refused early", () => {
    render();
    const strict = screen.getByRole("switch", { name: /Refuse the switch if the provider is not ready/i });
    expect(strict).toHaveAttribute("data-state", "checked");
  });

  it("shows skeleton rows while providers load, not defaulted controls (U-UX-03)", () => {
    hooks.isLoading = true;
    const saved = hooks.data;
    hooks.data = undefined;
    const { container } = render();
    expect(container.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByText(/Answers \(chat\)/)).not.toBeInTheDocument();
    hooks.data = saved;
  });

  it("shows an error state with retry when providers fail to load (U-UX-03)", async () => {
    const saved = hooks.data;
    hooks.data = undefined;
    hooks.isError = true;
    hooks.error = new Error("backend unreachable");
    render();
    expect(await screen.findByText(/Could not load providers/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(hooks.refetch).toHaveBeenCalled();
    hooks.data = saved;
  });
});
