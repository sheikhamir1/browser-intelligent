/**
 * Settings security cards (F-SAFE-05 env check, F-SAFE-02 never-save list):
 * findings render with their fixes; rules list/add/remove and the URL probe
 * round-trip through the mocked hooks.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { EnvSecurityCard, NeverSaveCard, SampleDataCard } from "@/components/settings/SecurityCards.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const hooks = {
  envData: null,
  rulesData: { items: [{ id: "r1", pattern: "bank.example.com" }], count: 1 },
  addMutate: vi.fn(),
  removeMutate: vi.fn(),
  checkMutate: vi.fn(),
  sampleStatus: { loaded: 0, available: 6 },
  loadSampleMutate: vi.fn(),
  removeSampleMutate: vi.fn(),
};

vi.mock("@/hooks/queries.js", async () => {
  const actual = await vi.importActual("@/hooks/queries.js");
  return {
    ...actual,
    useEnvCheck: () => ({
      data: hooks.envData,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
      refetch: vi.fn(),
    }),
    useNeverSaveRules: () => ({ data: hooks.rulesData, isLoading: false, isError: false, error: null, refetch: vi.fn() }),
    useAddNeverSaveRule: () => ({ mutate: hooks.addMutate, isPending: false }),
    useRemoveNeverSaveRule: () => ({ mutate: hooks.removeMutate, isPending: false }),
    useCheckNeverSave: () => ({ mutate: hooks.checkMutate, isPending: false }),
    useSampleStatus: () => ({ data: hooks.sampleStatus, isLoading: false }),
    useLoadSample: () => ({ mutate: hooks.loadSampleMutate, isPending: false }),
    useRemoveSample: () => ({ mutate: hooks.removeSampleMutate, isPending: false }),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  hooks.addMutate.mockImplementation((_pattern, opts) => opts?.onSuccess?.({ pattern: "bank.example.com" }));
  hooks.checkMutate.mockImplementation((_url, opts) =>
    opts?.onSuccess?.({ blocked: true, host: "bank.example.com", pattern: "bank.example.com" }),
  );
});

describe("EnvSecurityCard (F-SAFE-05)", () => {
  it("lists findings with severity and fix instructions", () => {
    hooks.envData = {
      findings: [
        {
          id: "postgres_password_default",
          severity: "error",
          title: "Database password is the well-known default",
          detail: "POSTGRES_PASSWORD is unset or set to a public default anyone can guess.",
          fix: "Set a random 12+ character POSTGRES_PASSWORD in .env",
        },
      ],
      summary: { error: 1, warn: 0, total: 1 },
      local_only: true,
      backend_host: "127.0.0.1",
    };
    renderWithProviders(<EnvSecurityCard />);
    expect(screen.getByText("Database password is the well-known default")).toBeInTheDocument();
    expect(screen.getByText(/Fix: Set a random 12\+ character/)).toBeInTheDocument();
    expect(screen.getByText(/1 error\(s\)/)).toBeInTheDocument();
  });

  it("shows an all-passed state when there are no findings", () => {
    hooks.envData = { findings: [], summary: { error: 0, warn: 0, total: 0 }, local_only: true, backend_host: "127.0.0.1" };
    renderWithProviders(<EnvSecurityCard />);
    expect(screen.getByText(/All checks passed/)).toBeInTheDocument();
  });
});

describe("NeverSaveCard (F-SAFE-02)", () => {
  it("lists existing patterns and removes them", async () => {
    renderWithProviders(<NeverSaveCard />);
    expect(screen.getByText("bank.example.com")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Remove bank.example.com/ }));
    expect(hooks.removeMutate).toHaveBeenCalledWith("r1");
  });

  it("adds a pattern from the input", async () => {
    renderWithProviders(<NeverSaveCard />);
    await userEvent.type(screen.getByLabelText(/Host pattern to block/), "evil.example.com");
    await userEvent.click(screen.getByRole("button", { name: /Add to never-save list/ }));
    expect(hooks.addMutate).toHaveBeenCalledWith("evil.example.com", expect.anything());
  });

  it("reports a blocked verdict from the URL probe", async () => {
    renderWithProviders(<NeverSaveCard />);
    await userEvent.type(screen.getByLabelText(/URL to test/), "https://bank.example.com/login");
    await userEvent.click(screen.getByRole("button", { name: /^Test$/ }));
    expect(await screen.findByText(/Blocked — “bank.example.com” matches/)).toBeInTheDocument();
  });
});

describe("SampleDataCard (F-USR-06)", () => {
  it("loads the sample dataset and disables remove when nothing is loaded", async () => {
    hooks.sampleStatus = { loaded: 0, available: 6 };
    renderWithProviders(<SampleDataCard />);
    expect(screen.getByText(/No sample documents loaded/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove sample documents/ })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: /Load sample dataset/ }));
    expect(hooks.loadSampleMutate).toHaveBeenCalledTimes(1);
  });

  it("offers refresh + remove once samples are loaded", () => {
    hooks.sampleStatus = { loaded: 6, available: 6 };
    renderWithProviders(<SampleDataCard />);
    expect(screen.getByText(/6 sample document\(s\) currently/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Refresh sample dataset/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove sample documents/ })).not.toBeDisabled();
  });
});
