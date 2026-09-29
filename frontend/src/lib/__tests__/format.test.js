/**
 * Formatting helper tests - the functions every view leans on, including the
 * date handling that jsdom+Vitest can get wrong on a non-UTC CI box.
 */
import { describe, expect, it } from "vitest";

import { compact, duration, fullTime, hostOf, lead, middleEllipsis, number, percent, relativeTime, tokenEstimate, withoutCitations } from "@/lib/format.js";

describe("number / compact / percent", () => {
  it("formats integers without decimals and keeps a fraction when present", () => {
    expect(number(1234)).toBe("1,234");
    expect(number(1.5)).toBe("1.5");
    expect(number(null)).toBe("0");
    expect(number("nope")).toBe("0");
  });

  it("percent() scales 0..1 by default and can be told the value is already a percentage", () => {
    expect(percent(0.812)).toBe("81%");
    expect(percent(81.2, { scale: false, digits: 1 })).toBe("81.2%");
    expect(percent(undefined)).toBe("-");
  });

  it("compact() shortens big counts for stat tiles", () => {
    expect(compact(12400)).toBe("12.4K");
  });
});

describe("duration", () => {
  it("switches units at 1s and 60s", () => {
    expect(duration(812)).toBe("812 ms");
    expect(duration(2400)).toBe("2.40 s");
    expect(duration(64_000)).toBe("1 m 04 s");
    expect(duration(-1)).toBe("-");
  });
});

describe("dates", () => {
  it("renders a friendly relative label and an absolute one", () => {
    const recent = new Date(Date.now() - 3 * 60_000).toISOString();
    expect(relativeTime(recent)).toMatch(/min/i);
    expect(fullTime(recent)).toMatch(/\d{4}/);
  });

  it("does not throw on null, garbage or already-parsed dates", () => {
    expect(relativeTime(null)).toBe("-");
    expect(fullTime("not a date")).toBe("-");
    expect(relativeTime(new Date())).toMatch(/second|minute/i);
  });
});

describe("hostOf", () => {
  it("strips www and survives non-http sources", () => {
    expect(hostOf("https://www.nvidia.com/news")).toBe("nvidia.com");
    expect(hostOf("notes://rag-evaluation")).toBe("note");
    expect(hostOf("chrome://extensions")).toBe("chrome");
    expect(hostOf(null)).toBe("local");
    expect(hostOf("not a url at all")).toBe("not a url at all");
  });
});

describe("text helpers", () => {
  it("lead() breaks at a sentence boundary when there is one inside the budget", () => {
    expect(lead("Alpha beta gamma. Delta echo.", 20)).toBe("Alpha beta gamma.");
  });

  it("lead() falls back to a hard cut with an ellipsis when there is not", () => {
    const truncated = lead(`${"word ".repeat(30)}Second sentence.`, 40);
    expect(truncated.endsWith("...")).toBe(true);
    expect(truncated.length).toBeLessThanOrEqual(43);
  });

  it("middleEllipsis() keeps both ends of a long title", () => {
    expect(middleEllipsis("aaaaaaaaaaaaaaaaaaaaaaaaaaaaazzzzzzzzzzzzzzzzzzzzz", 20)).toMatch(/^aaaa.+z+$/);
  });

  it("withoutCitations() removes [n] markers including adjacent ones", () => {
    expect(withoutCitations("Claims [1] and two [2][3].")).toBe("Claims and two.");
  });

  it("tokenEstimate() uses the same 4-chars-per-token heuristic as the backend", () => {
    expect(tokenEstimate("x".repeat(40))).toBe(10);
    expect(tokenEstimate("")).toBe(0);
  });
});
