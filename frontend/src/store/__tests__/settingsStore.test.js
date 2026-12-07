/**
 * The engine pin's contract (F-UX-16 follow-up).
 *
 * `provider`/`model` ride in the same sparse override bag as the retrieval
 * knobs, so the actions that clear them have to be surgical: retiring the pin
 * must not silently wipe a `top_k` the user tuned, and clearing everything must
 * not leave a half-written bag behind.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { useSettings } from "@/store/settingsStore.js";

describe("settingsStore provider pin", () => {
  beforeEach(() => {
    useSettings.setState({ overrides: {} });
  });

  it("keeps retrieval knobs while dropping only the engine pin", () => {
    useSettings.getState().setOverride("top_k", 9);
    useSettings.getState().setOverride("provider", "gemini");
    useSettings.getState().setOverride("model", "gemini-3.5-flash-lite");

    useSettings.getState().resetProviderPin();

    expect(useSettings.getState().overrides).toEqual({ top_k: 9 });
  });

  it("is a no-op when nothing is pinned", () => {
    useSettings.getState().setOverride("hybrid", false);
    useSettings.getState().resetProviderPin();
    expect(useSettings.getState().overrides).toEqual({ hybrid: false });
  });

  it("round-trips through the request payload as no provider override", () => {
    useSettings.getState().setOverride("provider", "gemini");
    useSettings.getState().resetProviderPin();

    // useChatStream sends provider/model only when present, so an empty pin
    // must produce no keys at all rather than empty strings.
    const overrides = useSettings.getState().overrides;
    expect(Object.keys(overrides)).not.toContain("provider");
    expect(Object.keys(overrides)).not.toContain("model");
  });
});