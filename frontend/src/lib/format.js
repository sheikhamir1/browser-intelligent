/**
 * Formatting + small pure helpers shared by the whole UI.
 *
 * Everything here is deliberately defensive: the API returns ISO strings,
 * `null` for optional fields, and numbers that may already be rounded, so a
 * single set of guards (null, NaN, "Invalid Date") keeps 20 components clean.
 */
import { formatDistanceToNowStrict, format, isValid, parseISO } from "date-fns";

/** clsx + tailwind-merge: conditional classes that never fight each other. */
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs) {
  return twMerge(clsx(inputs));
}

/** 1234 -> "1,234"; null/undefined -> "0". */
export function number(value, fallback = "0") {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return n.toLocaleString(undefined, { maximumFractionDigits: n % 1 === 0 ? 0 : 2 });
}

/** Compact counters for stat tiles: 12_400 -> "12.4k". */
export function compact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString(undefined, { notation: "compact", maximumFractionDigits: 1 });
}

/** 0.812 -> "81%". Accepts already-percentaged values via `{scale: false}`. */
export function percent(value, { digits = 0, scale = true } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "-";
  return `${(scale ? n * 100 : n).toFixed(digits)}%`;
}

/** Milliseconds -> "812 ms" / "2.4 s" / "1 m 04 s". */
export function duration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "-";
  if (n < 1000) return `${Math.round(n)} ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)} s`;
  const minutes = Math.floor(n / 60_000);
  const seconds = Math.round((n % 60_000) / 1000);
  return `${minutes} m ${String(seconds).padStart(2, "0")} s`;
}

/** Rough token count from characters (matches the backend's 4-chars/token heuristic). */
export function tokenEstimate(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}

/** "3 min ago" with an absolute title for the tooltip. Invalid dates -> "-". */
export function relativeTime(value) {
  const date = toDate(value);
  if (!date) return "-";
  return `${formatDistanceToNowStrict(date, { roundingMethod: "round" })} ago`;
}

/** Absolute timestamp, used in tooltips and export labels. */
export function fullTime(value) {
  const date = toDate(value);
  return date ? format(date, "d MMM yyyy, HH:mm") : "-";
}

export function shortDate(value) {
  const date = toDate(value);
  return date ? format(date, "d MMM") : "-";
}

function toDate(value) {
  if (!value) return null;
  const date = typeof value === "string" ? parseISO(value) : new Date(value);
  return isValid(date) ? date : null;
}

/** hostname without www, falling back to the label for non-http sources. */
export function hostOf(url, fallback = "local") {
  if (!url) return fallback;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "chrome:" || parsed.protocol === "about:") return parsed.protocol.replace(":", "");
    if (parsed.protocol === "notes:") return "note";
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return String(url).split("/")[0] || fallback;
  }
}

/** First sentence of a long string, for compact card subtitles. */
export function lead(text, max = 160) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  // Take the sentence only if it fills a reasonable part of the budget, otherwise
  // "Yes. <rest of a long paragraph>" would collapse to a two-character summary.
  return stop > Math.max(12, cut.length * 0.4) ? cut.slice(0, stop + 1) : `${cut.trimEnd()}...`;
}

/** Truncate in the middle so the informative end of a long title survives. */
export function middleEllipsis(text, max = 48) {
  const value = String(text ?? "");
  if (value.length <= max) return value;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${value.slice(0, head)}...${value.slice(-tail)}`;
}

/** Clipboard write with a textarea fallback for non-secure origins (http://LAN IP). */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

/** Client-side file save, used for "download transcript" fallbacks and exports. */
export function saveTextFile(filename, text, type = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Strip the inline `[n]` citation markers the model emits, for copy-to-clipboard
 * and for plain-text exports where the numbers are meaningless without the rail.
 */
export function withoutCitations(text) {
  return String(text ?? "").replace(/\s*\[\d{1,2}\]/g, "");
}

export const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));

/**
 * Plain-language job/document status (F-USR-02): the pipeline's internal
 * stage names (cleaning/chunking/embedding) become the three steps a person
 * actually waits for — Queued → Reading → Embedding → Ready/Failed.
 * Unknown statuses fall back to a capitalized version of the raw value.
 */
const FRIENDLY_STATUS = {
  new: "Waiting",
  pending: "Waiting",
  queued: "Waiting",
  cleaning: "Reading",
  chunking: "Reading",
  processing: "Reading",
  running: "Reading",
  embedding: "Understanding",
  embedded: "Ready",
  completed: "Ready",
  done: "Ready",
  ready: "Ready",
  partial: "Partly ready",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
  active: "Ready",
};

export function friendlyStatus(status) {
  const value = String(status ?? "unknown").toLowerCase();
  return FRIENDLY_STATUS[value] ?? value.replace(/^\w/, (c) => c.toUpperCase());
}

/** One-line phase for a set of active job statuses (the jobs pill). */
export function friendlyJobPhase(statuses) {
  const values = [...statuses].map((s) => String(s ?? "").toLowerCase());
  if (values.some((s) => s === "embedding" || s === "processing")) return "Understanding your pages";
  if (values.some((s) => ["cleaning", "chunking", "running"].includes(s))) return "Reading your pages";
  return "Waiting to start";
}
