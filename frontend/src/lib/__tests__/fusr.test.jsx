/**
 * F-USR-02/03/07/08 units: friendly status labels, glossary terms, friendly
 * error fix-lines, and the hidden-tab notification helper.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { friendlyJobPhase, friendlyStatus } from "@/lib/format.js";
import { friendlyFix, withFix } from "@/lib/friendlyError.js";
import { glossaryTerm } from "@/lib/glossary.js";
import { notifyFinished } from "@/lib/notify.js";
import { StatusBadge } from "@/components/ui/Button.jsx";
import { Term } from "@/components/common/Term.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

describe("friendlyStatus (F-USR-02)", () => {
  it("maps pipeline stages to the plain Queued → Reading → Understanding → Ready story", () => {
    expect(friendlyStatus("queued")).toBe("Waiting");
    expect(friendlyStatus("pending")).toBe("Waiting");
    expect(friendlyStatus("cleaning")).toBe("Reading");
    expect(friendlyStatus("chunking")).toBe("Reading");
    expect(friendlyStatus("processing")).toBe("Reading");
    expect(friendlyStatus("embedding")).toBe("Understanding");
    expect(friendlyStatus("embedded")).toBe("Ready");
    expect(friendlyStatus("completed")).toBe("Ready");
    expect(friendlyStatus("failed")).toBe("Failed");
    expect(friendlyStatus("something-else")).toBe("Something-else");
  });

  it("picks the furthest phase for the jobs pill", () => {
    expect(friendlyJobPhase(["queued"])).toBe("Waiting to start");
    expect(friendlyJobPhase(["queued", "cleaning"])).toBe("Reading your pages");
    expect(friendlyJobPhase(["cleaning", "embedding"])).toBe("Understanding your pages");
    expect(friendlyJobPhase([])).toBe("Waiting to start");
  });

  it("StatusBadge shows the friendly label, keeping the raw status as title", () => {
    renderWithProviders(<StatusBadge status="embedding" />);
    const badge = screen.getByText("Understanding");
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveAttribute("title", "embedding");
  });
});

describe("glossary terms (F-USR-03)", () => {
  it("has plain-language definitions for the core concepts", () => {
    expect(glossaryTerm("embedding")).toMatch(/numbers that capture its meaning/);
    expect(glossaryTerm("reindex")).toMatch(/recomputes/);
    expect(glossaryTerm("nope")).toBeNull();
  });

  it("Term shows its definition on hover/focus", async () => {
    renderWithProviders(<Term term="embedding">embedding</Term>);
    await userEvent.hover(screen.getByText("embedding"));
    expect(await screen.findByText(/numbers that capture its meaning/)).toBeInTheDocument();
  });
});

describe("friendly errors (F-USR-07)", () => {
  it("adds a fix line for known actionable failures", () => {
    expect(friendlyFix("Failed to fetch")).toMatch(/backend is running/);
    expect(
      friendlyFix(
        "en.wikipedia.org is refusing more requests right now (the site's own HTTP 429 rate limit, not the AI provider)",
      ),
    ).toMatch(/site you're saving/);
    expect(friendlyFix("Request failed with status 429")).toMatch(/rate-limiting/);
    expect(friendlyFix("503 UNAVAILABLE: model is experiencing high demand")).toMatch(/temporarily busy/);
    expect(friendlyFix("GOOGLE_API_KEY is not set")).toMatch(/\.env/);
    expect(friendlyFix("Connection refused to Ollama at 11434")).toMatch(/Start Ollama/);
    expect(friendlyFix("Something entirely unexpected")).toBeNull();
  });

  it("withFix appends the tip once and leaves unknown errors untouched", () => {
    const tipped = withFix("Failed to fetch");
    expect(tipped).toContain("Tip:");
    expect(withFix(tipped)).toBe(tipped);
    expect(withFix("plain failure")).toBe("plain failure");
  });
});

describe("notifyFinished (F-USR-08)", () => {
  const originalNotification = globalThis.Notification;

  beforeEach(() => {
    globalThis.Notification = vi.fn(function MockNotification() {});
    globalThis.Notification.permission = "granted";
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
  });

  afterEach(() => {
    globalThis.Notification = originalNotification;
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
  });

  it("fires only while the tab is hidden", () => {
    expect(notifyFinished("Import finished", "3 files are ready")).toBe(true);
    expect(globalThis.Notification).toHaveBeenCalledWith("Import finished", expect.objectContaining({ body: "3 files are ready" }));

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    expect(notifyFinished("Import finished", "visible now")).toBe(false);
  });

  it("stays silent without permission", () => {
    globalThis.Notification.permission = "denied";
    expect(notifyFinished("Import finished", "nope")).toBe(false);
  });
});
