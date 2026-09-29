/**
 * Vitest setup: DOM matchers, a stable environment, and the two APIs jsdom lacks
 * that this app genuinely depends on.
 *
 * `ResizeObserver` / `IntersectionObserver` are required by Radix's popper and by
 * our auto-scroll; `matchMedia` decides the initial theme. Mocking them here (not
 * per test) keeps each test file about behaviour instead of polyfills.
 */
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeAll, vi } from "vitest";
import { cleanup } from "@testing-library/react";

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

beforeAll(() => {
  globalThis.ResizeObserver = globalThis.ResizeObserver || NoopObserver;
  globalThis.IntersectionObserver = globalThis.IntersectionObserver || NoopObserver;

  if (!window.matchMedia) {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
  }

  // TextDecoderStream is what the SSE reader pipes through; jsdom has TextDecoder
  // but not the stream wrapper, so provide a minimal identity transform.
  if (typeof globalThis.TextDecoderStream === "undefined") {
    globalThis.TextDecoderStream = class extends TransformStream {
      constructor() {
        const decoder = new TextDecoder();
        super({ transform: (chunk, controller) => controller.enqueue(decoder.decode(chunk, { stream: true })) });
      }
    };
  }
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});
