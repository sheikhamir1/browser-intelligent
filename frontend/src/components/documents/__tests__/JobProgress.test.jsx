/**
 * JobProgress tests.
 *
 * The dual payload shape is the whole point: `/api/documents/{id}` embeds a flat
 * job object while `/api/ingest/status/{id}` nests `progress`. A regression here
 * shows up as "stuck at 0%" in the library, which looks like a backend bug.
 */
import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";

import { JobProgress, normaliseJob, progressOf } from "@/components/documents/JobProgress.jsx";
import { renderWithProviders } from "@/test/utils.jsx";

const render = (job) => renderWithProviders(<JobProgress job={job} />);

describe("normaliseJob", () => {
  it("reads the flat job object from the document payload", () => {
    expect(
      normaliseJob({ status: "processing", total_chunks: 20, embedded_chunks: 5, failed_chunks: 0, percent: 25, duration_ms: 900 }),
    ).toMatchObject({ status: "processing", total: 20, embedded: 5, percent: 25, duration_ms: 900 });
  });

  it("reads the nested progress object from the status endpoint", () => {
    expect(normaliseJob({ status: "running", progress: { total: 4, embedded: 2, failed: 1, percent: 50, eta_seconds: 12 } })).toMatchObject({
      total: 4,
      embedded: 2,
      failed: 1,
      percent: 50,
      eta_seconds: 12,
    });
  });

  it("derives a percentage when the server sends only counters", () => {
    expect(progressOf({ status: "running", embedded_chunks: 3, total_chunks: 12 })).toBe(25);
  });

  it("returns null percent for an unknown total so the bar goes indeterminate", () => {
    expect(progressOf({ status: "pending" })).toBeNull();
  });

  it("treats a failed job as finished, with the error kept for display", () => {
    expect(normaliseJob({ status: "failed", error_message: "embedding API returned 429" })).toMatchObject({
      percent: 100,
      error_message: "embedding API returned 429",
    });
  });

  it("falls back to the document's ingestion_status when there is no job row", () => {
    expect(normaliseJob({ ingestion_status: "embedded" }).status).toBe("embedded");
  });
});

describe("JobProgress", () => {
  it("shows counters, status and an ETA while running", () => {
    render({ status: "running", progress: { total: 10, embedded: 4, failed: 0, percent: 40, eta_seconds: 25 } });
    expect(screen.getByText("4/10 chunks embedded")).toBeInTheDocument();
    expect(screen.getByText("running")).toBeInTheDocument();
    expect(screen.getByText(/~25\.0 s left/)).toBeInTheDocument();
  });

  it("shows the failure reason for a failed job", () => {
    render({
      status: "failed",
      total_chunks: 8,
      embedded_chunks: 2,
      failed_chunks: 6,
      percent: 100,
      error_message: "dimension mismatch: 768 vs 1536",
    });
    expect(screen.getByText(/dimension mismatch/)).toBeInTheDocument();
  });

  it("shows elapsed time once a job is done", () => {
    render({ status: "completed", total_chunks: 12, embedded_chunks: 12, percent: 100, duration_ms: 438 });
    expect(screen.getByText(/438 ms/)).toBeInTheDocument();
  });
});
