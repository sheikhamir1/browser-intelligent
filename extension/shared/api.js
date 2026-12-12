/**
 * Thin API client for the extension.
 *
 * Deliberately independent of the frontend's `src/lib/api.js`: an extension cannot
 * import from another project, and it needs different behaviour anyway - the base
 * URL is user input from `chrome.storage`, not `import.meta.env`, and there is no
 * dev proxy to make relative URLs work.
 *
 * Every call goes through the service worker, not the page: a fetch started from
 * the worker carries the extension's host permissions, so a locally running API
 * without permissive CORS still works. The popup and options page route their
 * calls through `chrome.runtime.sendMessage` for the same reason.
 */

/** @typedef {{url:string, title?:string, html?:string, text?:string, tags?:string[], metadata?:object}} SavePayload */

import { getAppLockToken } from "./defaults.js";

/** Errors carry a human-readable message plus an optional code the UI can branch on. */
export class ExtensionApiError extends Error {
  constructor(message, { code = "request_failed", status = 0, detail = null } = {}) {
    super(message);
    this.name = "ExtensionApiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/** Normalise whatever the server sent into a message we can show in a bubble. */
function describeError(response, body) {
  // The backend's standard error envelope: {"error": {"code", "message", ...}}.
  // This is how the app lock (401 app_locked) and other handled errors arrive.
  const envelope = body?.error;
  if (envelope && typeof envelope === "object") {
    return {
      message: envelope.message || `Request failed with HTTP ${response.status}`,
      code: envelope.code || (response.status === 401 ? "app_locked" : "api"),
    };
  }
  const detail = body?.detail;
  if (Array.isArray(detail)) {
    // FastAPI 422s are a list of {loc, msg}; the field is the useful part.
    return {
      message: detail.map((item) => `${(item.loc ?? []).slice(1).join(".") || "body"}: ${item.msg}`).join("; "),
      code: "validation",
    };
  }
  if (typeof detail === "string") return { message: detail, code: response.status === 422 ? "validation" : "api" };
  return { message: `Request failed with HTTP ${response.status}`, code: "api" };
}

/**
 * @param {string} base  e.g. "http://localhost:3002" (no trailing slash)
 * @param {string} path
 * @param {{method?: string, body?: object|FormData, timeout?: number}} [options]
 */
export async function request(base, path, { method = "GET", body, timeout = 30_000 } = {}) {
  const cleanBase = String(base || "").replace(/\/+$/, "");
  // An empty/invalid base would otherwise resolve *relative* to the extension
  // origin and fail with a baffling network error. Fail fast and clearly.
  if (!/^https?:\/\/[^/]+/.test(cleanBase)) {
    throw new ExtensionApiError("API base URL is not set. Set it in this extension's options (e.g. http://localhost:3002).", {
      code: "bad_base",
    });
  }
  const url = `${cleanBase}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  const headers = {};
  // Multipart uploads must keep the boundary the browser generates, so only
  // plain object bodies get the JSON content type.
  const isForm = typeof FormData !== "undefined" && body instanceof FormData;
  if (body && !isForm) headers["content-type"] = "application/json";
  // App lock: stored locally, attached to every call when present. Harmless on
  // the exempt routes (/api/health, /api/auth/unlock) and required everywhere else.
  const lockToken = await getAppLockToken();
  if (lockToken) headers["x-app-lock"] = lockToken;

  let response;
  try {
    response = await fetch(url, {
      method,
      signal: controller.signal,
      headers,
      body: isForm ? body : body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    clearTimeout(timer);
    const aborted = error?.name === "AbortError";
    throw new ExtensionApiError(
      aborted
        ? `The API did not answer within ${Math.round(timeout / 1000)}s. Is the backend still running?`
        : `Cannot reach ${url}. Is the backend running? Check the API base URL in this extension's options.`,
      { code: aborted ? "timeout" : "network" },
    );
  }
  clearTimeout(timer);

  const text = await response.text();
  const parsed = text ? safeJson(text) : null;
  if (!response.ok) {
    const described = describeError(response, parsed);
    throw new ExtensionApiError(described.message, { code: described.code, status: response.status, detail: described.message });
  }
  return parsed ?? {};
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // A proxy or login page answering with HTML is a very common local setup bug.
    throw new ExtensionApiError("The API replied with a non-JSON body. Is the API base URL pointing at the backend (not the frontend dev server)?", {
      code: "not_json",
    });
  }
}

export const api = {
  /** Liveness, used by the popup header and the options "Test connection" button. */
  health: (base) => request(base, "/api/health", { timeout: 6_000 }),

  /** Limits we must respect client-side (max_html_chars) plus feature flags. */
  config: (base) => request(base, "/api/config", { timeout: 6_000 }),

  /** Exchange the app-lock passphrase for a token (empty token = no lock set). */
  unlock: (base, passphrase) => request(base, "/api/auth/unlock", { method: "POST", body: { passphrase }, timeout: 10_000 }),

  /** Collections for the options-page default-collection picker. */
  collections: (base) => request(base, "/api/collections", { timeout: 10_000 }),

  /**
   * Save one page. The backend cleans the HTML, chunks and embeds it, and returns
   * a job id we can poll for progress.
   * @param {SavePayload} payload
   */
  savePage: (base, payload) => request(base, "/api/ingest", { method: "POST", body: payload, timeout: 120_000 }),

  /** Save a note (no URL needed) - used by "save selection". */
  saveText: (base, payload) => request(base, "/api/ingest/text", { method: "POST", body: payload, timeout: 120_000 }),

  /** Fetch-and-index a URL server-side, for pages we should not scrape in-page. */
  saveUrl: (base, payload) => request(base, "/api/ingest/url", { method: "POST", body: payload, timeout: 120_000 }),

  /**
   * Batch save, capped at 50 items by the server. `fetch:false` means the items
   * already carry scraped HTML (the whole point of running it in the browser).
   */
  saveBulk: (base, items, { fetch: fetchServerSide = false } = {}) =>
    request(base, "/api/ingest/bulk", { method: "POST", body: { items, fetch: fetchServerSide }, timeout: 300_000 }),

  /**
   * Import a Netscape bookmark file (folder subtree). Returns {queued, blocked,
   * total, folders}; the server fetches and embeds the pages in the background.
   */
  importBookmarks: (base, html, collectionId) => {
    const form = new FormData();
    form.append("file", new Blob([String(html)], { type: "text/html" }), "bookmarks.html");
    if (collectionId) form.append("collection_id", collectionId);
    return request(base, "/api/ingest/bookmarks", { method: "POST", body: form, timeout: 120_000 });
  },

  /** Progress of a single ingestion job. */
  jobStatus: (base, jobId) => request(base, `/api/ingest/status/${encodeURIComponent(jobId)}`, { timeout: 10_000 }),
};
