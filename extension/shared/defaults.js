/**
 * Shared defaults + storage helpers for the extension.
 *
 * Importable ES module used by the service worker, the popup and the options page.
 * Two storages on purpose:
 *   - `sync`  : settings, because they should follow the user between machines.
 *   - `local` : the recent-save log and the app-lock token (a secret must never
 *               sync to the cloud), because they are machine-specific.
 */

export const DEFAULT_SETTINGS = {
  /** Where the API lives. Default is the Docker-published web origin, whose nginx
   *  proxies /api to the backend - so a stock Docker install works out of the box.
   *  Native runs: http://localhost:8003 (backend) - see options help text. */
  apiBase: "http://localhost:3002",
  /** Frontend origin for "Open dashboard": same Docker web origin by default;
   *  native Vite dev is http://localhost:5175. */
  dashboardUrl: "http://localhost:3002",
  /** "html" sends the scraped DOM (best structure, larger payload); "text" sends visible text only. */
  capture: "html",
  /** Client-side cap so a giant SPA never 422s on the server's own limit. */
  maxHtmlChars: 400_000,
  /** Comma-separated tags applied to every save. */
  defaultTags: "",
  /** Also tag with the site host and "selection"/"bulk" so a save is traceable. */
  autoTags: true,
  /** Bulk tab saves: scrape each tab (faster, works behind logins) or let the server fetch. */
  bulkMode: "scrape",
  /** Ask before queueing more than three tabs. */
  confirmBulk: true,
  /** Popup and options theme: "light", "dark", or "system" (follows OS). */
  theme: "light",
  /** Hosts that must never be saved (U-EXT-03): comma/newline list, supports *.example.com. */
  neverSaveHosts: "",
  /** Collection every save is filed into ("" = unfiled). The extension cannot see
   *  the Library's currently-selected collection, so this is the explicit choice. */
  defaultCollectionId: "",
};

const HISTORY_LIMIT = 30;

/** Read settings merged over the defaults (older installs may lack a key). */
export async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function saveSettings(patch) {
  await chrome.storage.sync.set(patch);
  return getSettings();
}

/* ------------------------------------------------------------------ app lock */

/** Storage key for the stateless X-App-Lock token (local only - never synced). */
const TOKEN_KEY = "appLockToken";

/**
 * The stored app-lock token, or "" when unlocked/not needed. Never throws:
 * a storage hiccup must not break every API call (the request then simply
 * goes out without the header, exactly like an unconfigured lock).
 */
export async function getAppLockToken() {
  try {
    const stored = await chrome.storage.local.get({ [TOKEN_KEY]: "" });
    return String(stored[TOKEN_KEY] ?? "");
  } catch {
    return "";
  }
}

export async function setAppLockToken(token) {
  await chrome.storage.local.set({ [TOKEN_KEY]: token || "" });
}

/** Recent saves, newest first. Each entry: {jobId, documentId, url, title, status, percent, error, at, kind}. */
export async function getHistory() {
  const stored = await chrome.storage.local.get({ history: [] });
  return Array.isArray(stored.history) ? stored.history : [];
}

/** Insert or update by job id (the worker updates status; the popup creates the row). */
export async function upsertHistory(entry) {
  const history = await getHistory();
  const index = history.findIndex((item) => item.jobId && item.jobId === entry.jobId);
  if (index >= 0) history[index] = { ...history[index], ...entry, at: history[index].at };
  else history.unshift({ at: Date.now(), percent: 0, status: "queued", ...entry });

  const trimmed = history.slice(0, HISTORY_LIMIT);
  await chrome.storage.local.set({ history: trimmed });
  return trimmed;
}

export async function clearHistory() {
  await chrome.storage.local.set({ history: [] });
}

/** Merge the user's tags, the defaults and the automatic ones; the API allows 12. */
export function buildTags({ manual = [], defaults = "", auto = [] } = {}) {
  const splitDefaults = String(defaults || "")
    .split(/[,\n]/)
    .map((tag) => tag.trim().toLowerCase())
    .filter(Boolean);
  const cleaned = [...manual, ...splitDefaults, ...auto]
    .map((tag) => String(tag).trim().toLowerCase().replace(/[^\w.\-+/:# ]+/g, "").trim().slice(0, 32))
    .filter(Boolean);
  return [...new Set(cleaned)].slice(0, 12);
}

/** host of a URL, used both for auto-tagging and for the popup's row label. */
export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Normalise a never-save setting (string or list) into lowercase patterns. */
export function neverSavePatterns(value) {
  const parts = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]/);
  return parts
    .map((part) => String(part).trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, ""))
    .filter(Boolean);
}

/**
 * True when the URL's host is on the never-save list (U-EXT-03).
 * Patterns: exact host (`example.com`) or wildcard subdomain (`*.example.com`,
 * which also matches the bare host). Empty/invalid URLs never match.
 */
export function isNeverSaveHost(url, patterns) {
  const host = hostOf(url).toLowerCase();
  if (!host) return false;
  return neverSavePatterns(patterns).some((pattern) => {
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(1); // ".example.com"
      return host.endsWith(suffix) || host === pattern.slice(2);
    }
    return host === pattern;
  });
}

export function truncate(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
