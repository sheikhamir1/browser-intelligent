/**
 * SSE parser tests.
 *
 * The parser is the only place where a malformed frame can silently eat an
 * answer, so the cases here are the ones the backend and its proxies actually
 * produce: heartbeats, frames split across network chunks, `event:` without a
 * `type` in the JSON, and data frames that are not JSON at all.
 */
import { describe, expect, it, vi } from "vitest";

import { createSseParser } from "@/lib/sse.js";

const frames = (...events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");

describe("createSseParser", () => {
  it("emits one event per complete frame, in order", () => {
    const seen = [];
    const parser = createSseParser((event) => seen.push(event));
    parser.push(frames({ type: "status", stage: "preparing" }, { type: "token", content: "Hello" }, { type: "done", answer: "Hello" }));

    expect(seen.map((event) => event.type)).toEqual(["status", "token", "done"]);
    expect(seen[1].content).toBe("Hello");
  });

  it("keeps a partial frame until the rest arrives", () => {
    const onEvent = vi.fn();
    const parser = createSseParser(onEvent);

    const full = frames({ type: "token", content: "chunky" });
    const half = full.slice(0, 18);
    parser.push(half);
    expect(onEvent).not.toHaveBeenCalled();

    parser.push(full.slice(18));
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0][0]).toMatchObject({ type: "token", content: "chunky" });
  });

  it("ignores heartbeat comment frames", () => {
    const onEvent = vi.fn();
    const parser = createSseParser(onEvent);
    parser.push(": ping\n\n: ping\n\nevent: token\ndata: {\"type\":\"token\",\"content\":\"x\"}\n\n");
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it("falls back to the event: line when the data is not JSON", () => {
    const seen = [];
    const parser = createSseParser((event) => seen.push(event));
    parser.push("event: token\ndata: plain text\n\n");
    expect(seen[0]).toMatchObject({ type: "token", content: "plain text" });
  });

  it("joins multi-line data frames before parsing", () => {
    const seen = [];
    const parser = createSseParser((event) => seen.push(event));
    // A pretty-printed payload: two data lines belong to one event.
    parser.push('event: done\ndata: {"type":"done",\ndata:  "answer":"ok"}\n\n');
    expect(seen).toHaveLength(1);
    expect(seen[0].answer).toBe("ok");
  });

  it("flushes a frame the server never terminated", () => {
    const seen = [];
    const parser = createSseParser((event) => seen.push(event));
    parser.push('event: token\ndata: {"type":"token","content":"tail"}');
    expect(seen).toHaveLength(0);
    parser.end();
    expect(seen[0].content).toBe("tail");
  });

  it("passes unknown event types through untouched (forward compatible)", () => {
    const seen = [];
    const parser = createSseParser((event) => seen.push(event));
    parser.push(frames({ type: "future_event", payload: 42 }));
    expect(seen[0]).toEqual({ type: "future_event", payload: 42 });
  });
});
