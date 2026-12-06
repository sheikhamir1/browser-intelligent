/**
 * Chart palette accessor (U-UX-16).
 *
 * No charts exist in the UI yet; when they land (dashboard trends etc.) they
 * must color from the active theme's --chart-1..5 tokens (index.css) rather
 * than a fixed palette that clashes with dark/neon/ember surfaces. Callers
 * pass the token values straight into fill/stroke styles:
 * `style={{ color: chartColor(i) }}` / `fill={chartColor(i)}`.
 */

export const CHART_VAR_NAMES = ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-5"];

export function chartColor(index) {
  const name = CHART_VAR_NAMES[index % CHART_VAR_NAMES.length];
  return `var(${name})`;
}

export function chartPalette() {
  return CHART_VAR_NAMES.map((name) => `var(${name})`);
}
