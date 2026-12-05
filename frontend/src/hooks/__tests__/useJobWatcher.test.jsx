/**
 * useJobWatcher stream test (U-ING-04).
 *
 * The watcher prefers the SSE jobs stream: one message updates progress for
 * every watched id, in the same shape the polling path returned. EventSource
 * is faked (jsdom has none) and emits a snapshot by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";

import { queryClient } from "@/lib/queryClient.js";
import { useJobWatcher } from "@/hooks/queries.js";
import * as api from "@/lib/api.js";

vi.mock("@/lib/api.js", async () => {
  const actual = await vi.importActual("@/lib/api.js");
  return { ...actual, ingestApi: { ...actual.ingestApi, job: vi.fn() } };
});

class FakeEventSource {
  static instances = [];

  constructor(url) {
    this.url = url;
    this.closed = false;
    FakeEventSource.instances.push(this);
  }

  close() {
    this.closed = true;
  }

  emit(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource;
  vi.mocked(api.ingestApi.job).mockResolvedValue({
    job_id: "job-1",
    status: "running",
    document_id: "doc-1",
    progress: { total: 4, embedded: 1, failed: 0, percent: 25 },
  });
});

afterEach(() => {
  delete globalThis.EventSource;
});

const wrapper = ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;

describe("useJobWatcher (SSE-first)", () => {
  it("updates progress from the jobs stream", async () => {
    const { result } = renderHook(() => useJobWatcher({ "job-1": true }), { wrapper });

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(FakeEventSource.instances[0].url).toContain("/api/ingest/jobs/stream");

    act(() => {
      FakeEventSource.instances[0].emit({
        items: [
          { id: "job-1", status: "running", document_id: "doc-1", total_chunks: 4, embedded_chunks: 3, failed_chunks: 0, percent: 75 },
          { id: "other", status: "running", document_id: "doc-2", total_chunks: 1, embedded_chunks: 0, failed_chunks: 0, percent: 0 },
        ],
        count: 2,
      });
    });

    expect(result.current.progress["job-1"].progress.percent).toBe(75);
    expect(result.current.progress.other).toBeUndefined();
    expect(result.current.hasActive).toBe(true);
  });
});
