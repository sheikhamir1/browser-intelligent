/**
 * Chart palette (U-UX-16): tokens resolve through the active theme's CSS
 * custom properties, cycling every five series.
 */
import { describe, expect, it } from "vitest";

import { chartColor, chartPalette, CHART_VAR_NAMES } from "@/lib/chartPalette.js";

describe("chartPalette", () => {
  it("returns the five theme token references in order", () => {
    expect(chartPalette()).toEqual(CHART_VAR_NAMES.map((name) => `var(${name})`));
    expect(CHART_VAR_NAMES).toHaveLength(5);
  });

  it("cycles colors past the fifth series", () => {
    expect(chartColor(0)).toBe("var(--chart-1)");
    expect(chartColor(5)).toBe("var(--chart-1)");
    expect(chartColor(7)).toBe("var(--chart-3)");
  });
});
