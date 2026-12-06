/**
 * AppLockScreen tests (U-SEC-13): correct passphrase unlocks (token handed
 * back), wrong passphrase shows the backend error and stays locked.
 */
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { AppLockScreen } from "@/components/layout/AppLockScreen.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return { ...actual, authApi: { unlock: vi.fn() } };
});

describe("<AppLockScreen />", () => {
  it("unlocks with the correct passphrase", async () => {
    const user = userEvent.setup();
    vi.mocked(api.authApi.unlock).mockResolvedValue({ unlocked: true, token: "tok-123" });
    const onUnlock = vi.fn();
    renderWithProviders(<AppLockScreen onUnlock={onUnlock} />);

    await user.type(screen.getByLabelText("Passphrase"), "correct horse");
    await user.click(screen.getByRole("button", { name: /Unlock/ }));

    expect(api.authApi.unlock).toHaveBeenCalledWith("correct horse");
    expect(onUnlock).toHaveBeenCalledWith("tok-123");
  });

  it("shows the backend error for a wrong passphrase", async () => {
    const user = userEvent.setup();
    vi.mocked(api.authApi.unlock).mockRejectedValue(new Error("Incorrect passphrase"));
    const onUnlock = vi.fn();
    renderWithProviders(<AppLockScreen onUnlock={onUnlock} />);

    await user.type(screen.getByLabelText("Passphrase"), "wrong");
    await user.click(screen.getByRole("button", { name: /Unlock/ }));

    expect(await screen.findByText(/Incorrect passphrase/)).toBeInTheDocument();
    expect(onUnlock).not.toHaveBeenCalled();
  });
});
