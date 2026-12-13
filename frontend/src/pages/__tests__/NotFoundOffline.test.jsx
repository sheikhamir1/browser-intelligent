/**
 * 404 + offline page tests (U-UX-06).
 */
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useLocation } from "react-router-dom";

import NotFoundPage from "@/pages/NotFoundPage.jsx";
import OfflinePage from "@/pages/OfflinePage.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="loc">{location.pathname}</div>;
}

describe("NotFoundPage", () => {
  it("names the missed path and offers working exits", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <>
        <NotFoundPage />
        <LocationProbe />
      </>,
      { route: "/no/such/route" },
    );

    expect(await screen.findByText(/That page does not exist/)).toBeInTheDocument();
    expect(screen.getAllByText("/no/such/route").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /Open library/ }));
    expect(screen.getByTestId("loc")).toHaveTextContent("/library");
  });
});

describe("OfflinePage", () => {
  it("explains the failure and retries on demand", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    renderWithProviders(<OfflinePage onRetry={onRetry} />);

    expect(await screen.findByText(/Server unreachable/)).toBeInTheDocument();
    expect(screen.getByText(/uvicorn app.main:app --port 8003/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Try again/ }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
