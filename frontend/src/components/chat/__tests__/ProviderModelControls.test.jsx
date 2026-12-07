/**
 * The chat bar must name the engine that will actually answer (F-UX-16 follow-up).
 *
 * Reported live: after switching the server default to NVIDIA/minimax, the
 * composer still read "Gemini 3.5 flash" and every question went out with
 * `provider: gemini` - a pin left in localStorage from an earlier pick, still
 * overriding the new default. Two behaviours are pinned here so that cannot
 * come back:
 *
 *   1. with no pin, the bar shows the server default and the default model;
 *   2. a pin is visible as a pin, and "Use server default" returns to the
 *      server's answer;
 *   3. a pin the backend cannot honour (engine not offered / model not in that
 *      engine's list) heals itself instead of naming a dead engine.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { providersApi } from "@/lib/api.js";
import { ProviderModelControls } from "@/components/chat/ProviderModelControls.jsx";
import { queryKeys } from "@/lib/queryClient.js";
import { useSettings } from "@/store/settingsStore.js";
import { renderWithProviders } from "@/test/utils.jsx";

/** The live `/api/providers/models` shape this component reads (arms[]). */
function catalog({ provider = "nvidia", current = "minimaxai/minimax-m3.1-flash", engine = "nvidia" } = {}) {
  const arms = {
    gemini: { provider: "gemini", label: "Gemini", current: "gemini-3.5-flash-lite", options: [{ id: "gemini-3.5-flash-lite" }, { id: "gemini-2.5-flash" }], active: engine === "gemini", per_request: true, available: true },
    nvidia: { provider: "nvidia", label: "NVIDIA", current: "minimaxai/minimax-m3.1-flash", options: [{ id: "minimaxai/minimax-m3.1-flash" }, { id: "meta/llama-3.1-8b-instruct" }], active: engine === "nvidia", per_request: true, available: true },
    ollama: { provider: "ollama", label: "Ollama", current: "llama3.2:1b", options: [{ id: "llama3.2:1b" }], active: engine === "ollama", per_request: true, available: true },
    offline: { provider: "offline", label: "Offline", current: "extractive-offline", options: [], active: engine === "offline", per_request: true, available: true },
  };
  return { chat: { provider, current, options: [], arms: Object.values(arms) } };
}

function renderControls({ models = {}, config = { llm: { provider: "nvidia" } } } = {}) {
  return renderWithProviders(<ProviderModelControls />, {
    seed: [
      [queryKeys.modelCatalog(true), models.chat ? models : catalog()],
      [queryKeys.config, config],
    ],
  });
}

const providerSelect = () => screen.getByLabelText("Answering provider");
const modelSelect = () => screen.getByLabelText("Model");

/** The selected option's text, i.e. what the control is claiming right now. */
const selectedText = (select) => select.selectedOptions[0].textContent.trim();

describe("ProviderModelControls", () => {
  beforeEach(() => {
    useSettings.setState({ overrides: {} });
  });

  it("shows the server default and its model when nothing is pinned", () => {
    renderControls();
    expect(selectedText(providerSelect())).toBe("Server default (NVIDIA)");
    expect(selectedText(modelSelect())).toBe("minimaxai/minimax-m3.1-flash (default)");
    expect(screen.queryByText("override")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Answer with the server default again")).not.toBeInTheDocument();
  });

  it("follows the server arm when the default is another engine", () => {
    // `config` is the primary source for the active arm and the catalog is the
    // fallback, so both have to say ollama for the bar to - and the test seeds
    // them the way the live endpoints report after a switch.
    renderControls({
      models: catalog({ provider: "ollama", current: "llama3.2:1b", engine: "ollama" }),
      config: { llm: { provider: "ollama" } },
    });
    expect(selectedText(providerSelect())).toBe("Server default (Ollama)");
    expect(selectedText(modelSelect())).toBe("llama3.2:1b (default)");
  });

  it("shows a pinned engine as an override, and 'Use server default' returns to it", async () => {
    const user = userEvent.setup();
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-3.5-flash-lite" } });
    renderControls();

    expect(selectedText(providerSelect())).toBe("Gemini");
    expect(selectedText(modelSelect())).toBe("gemini-3.5-flash-lite");
    expect(screen.getByText("override")).toBeInTheDocument();

    await user.click(screen.getByTitle("Answer with the server default again"));

    await waitFor(() => expect(selectedText(providerSelect())).toBe("Server default (NVIDIA)"));
    expect(selectedText(modelSelect())).toBe("minimaxai/minimax-m3.1-flash (default)");
    expect(screen.queryByText("override")).not.toBeInTheDocument();
    expect(useSettings.getState().overrides).toEqual({});
  });

  it("drops a pin on an engine the backend no longer offers", async () => {
    // A pin written while another backend was configured: offering only nvidia
    // and ollama now. The bar must not keep naming the dead engine.
    const models = catalog();
    models.chat.arms = models.chat.arms.filter((arm) => arm.provider !== "gemini");
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-3.5-flash-lite" } });

    renderControls({ models });

    await waitFor(() => expect(useSettings.getState().overrides).toEqual({}));
    expect(selectedText(providerSelect())).toBe("Server default (NVIDIA)");
    expect(selectedText(modelSelect())).toBe("minimaxai/minimax-m3.1-flash (default)");
  });

  it("drops a pinned model that the engine does not list", async () => {
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-1.0-deleted" } });
    renderControls();

    await waitFor(() => expect(useSettings.getState().overrides).toEqual({}));
    expect(selectedText(providerSelect())).toBe("Server default (NVIDIA)");
  });

  it("keeps a legitimate pin on an offered engine", async () => {
    useSettings.setState({ overrides: { provider: "ollama", model: "llama3.2:1b" } });
    renderControls();

    await waitFor(() => expect(screen.getByText("override")).toBeInTheDocument());
    expect(useSettings.getState().overrides).toEqual({ provider: "ollama", model: "llama3.2:1b" });
    expect(selectedText(providerSelect())).toBe("Ollama");
  });

  it("keeps a valid pin while the model catalog is still loading", async () => {
    // The self-heal effect must not mistake "catalog not here yet" for "engine
    // gone": on first render `arms` is empty, and dropping the pin then made a
    // legitimate choice silently vanish. Regression for the live loading race
    // (the pre-seeded tests never exercised an empty catalog).
    vi.spyOn(providersApi, "models").mockReturnValue(new Promise(() => {}));
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-3.5-flash-lite" } });

    renderWithProviders(<ProviderModelControls />, {
      seed: [[queryKeys.config, { llm: { provider: "nvidia" } }]],
    });

    // Give the effect a full turn; with the old logic the pin was cleared here.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(useSettings.getState().overrides).toEqual({ provider: "gemini", model: "gemini-3.5-flash-lite" });
  });

  it("picks an engine without leaking the previous engine's model into the request", async () => {
    const user = userEvent.setup();
    useSettings.setState({ overrides: { provider: "gemini", model: "gemini-3.5-flash-lite" } });
    renderControls();

    await user.selectOptions(providerSelect(), "nvidia");

    await waitFor(() => expect(useSettings.getState().overrides).toEqual({ provider: "nvidia" }));
    expect(selectedText(modelSelect())).toBe("minimaxai/minimax-m3.1-flash (default)");
  });
});