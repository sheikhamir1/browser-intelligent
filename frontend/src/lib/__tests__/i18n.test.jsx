/**
 * i18n tests (U-UX-09): translation lookup with English fallback, direction
 * mapping, and the shell rendering Arabic navigation when locale=ar.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { dirFor, translate } from "@/lib/i18n.js";
import { Sidebar } from "@/components/layout/Sidebar.jsx";
import { renderWithProviders } from "@/test/utils.jsx";
import { useSettings } from "@/store/settingsStore.js";

beforeEach(() => {
  useSettings.setState({ locale: "en" });
});

describe("translate / dirFor", () => {
  it("translates shell keys and falls back to English", () => {
    expect(translate("en", "navChat")).toBe("Chat");
    expect(translate("ar", "navChat")).toBe("المحادثة");
    expect(translate("xx", "navChat")).toBe("Chat");
    expect(translate("ar", "missingKey")).toBe("missingKey");
  });

  it("maps locales to text direction", () => {
    expect(dirFor("ar")).toBe("rtl");
    expect(dirFor("en")).toBe("ltr");
    expect(dirFor(undefined)).toBe("ltr");
  });
});

describe("Sidebar language", () => {
  it("renders Arabic navigation when locale is ar", async () => {
    useSettings.setState({ locale: "ar" });
    renderWithProviders(<Sidebar />, { route: "/chat" });

    expect(await screen.findByText("المحادثة")).toBeInTheDocument();
    expect(screen.getByText("محادثة جديدة")).toBeInTheDocument();
  });
});
