/**
 * Toast helper tests (U-UX-11): severity delegation and the Undo action
 * contract (clicking Undo runs the caller's restore; failures surface).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { toastError, toastSuccess, toastWarning, toastWithUndo } from "@/lib/toast.js";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

import { toast } from "sonner";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("toast helpers", () => {
  it("delegates severities to sonner", () => {
    toastSuccess("done");
    toastError("broken");
    toastWarning("careful");
    expect(toast.success).toHaveBeenCalledWith("done", undefined);
    expect(toast.error).toHaveBeenCalledWith("broken", undefined);
    expect(toast.warning).toHaveBeenCalledWith("careful", undefined);
  });

  it("toastWithUndo wires the Undo action to the callback", async () => {
    const onUndo = vi.fn(async () => {});
    toastWithUndo("Moved to Trash", onUndo);

    const options = toast.success.mock.calls[0][1];
    expect(options.action.label).toBe("Undo");
    options.action.onClick();
    await vi.waitFor(() => expect(onUndo).toHaveBeenCalledTimes(1));
  });

  it("surfaces undo failures as an error toast", async () => {
    toastWithUndo("Moved to Trash", async () => {
      throw new Error("restore exploded");
    });
    const options = toast.success.mock.calls[0][1];
    options.action.onClick();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Undo failed")));
  });
});
