/**
 * WhereSettingsLive tests (U-UX-08): the three storage levels and their
 * lifetimes are the whole point of the card - pin the wording.
 */
import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { WhereSettingsLive } from "@/components/settings/WhereSettingsLive.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

describe("<WhereSettingsLive />", () => {
  it("explains browser vs this-run vs .env lifetimes", () => {
    renderWithProviders(<WhereSettingsLive />);

    expect(screen.getByText("Where settings live")).toBeInTheDocument();
    expect(screen.getByText("this browser")).toBeInTheDocument();
    expect(screen.getByText(/Saved in this browser only/)).toBeInTheDocument();
    expect(screen.getByText("this run")).toBeInTheDocument();
    expect(screen.getByText(/restart the backend and it re-reads/)).toBeInTheDocument();
    expect(screen.getByText(".env file")).toBeInTheDocument();
    expect(screen.getByText(/Edit .env, then restart the backend/)).toBeInTheDocument();
  });
});
