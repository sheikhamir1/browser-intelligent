/**
 * Typed-ish API client for the FastAPI backend.
 *
 * Why hand-rolled instead of axios: the surface we need is ~20 endpoints, and
 * what we need beyond `fetch` is small - JSON error normalisation, query-string
 * building, timeouts that compose with a user-triggered abort, and SSE parsing.
 * Doing that in one file keeps the rest of the app free of URL strings and
 * makes every network call observable from a single place.
 *
 * Base URL resolution:
 *   - `VITE_API_URL` set (e.g. http://192.168.0.20:8003)  -> absolute calls (backend CORS must allow the origin).
 *   - `VITE_API_URL` empty (default)                       -> same-origin `/api/...` calls.
 * The default is the proxy-friendly one: `vite dev` forwards /api to the backend
 * (see vite.config.js) and nginx does the same in production, so the same build
 * artefact works in dev, in Docker and behind any host name.
 */

/** Base URL for all requests, without a trailing slash. */
export const API_BASE = String(import.meta.env.VITE_API_URL ?? "").replace(/\/+$/, "");

/** sessionStorage key for the app-lock token (U-SEC-13). */
export const APP_LOCK_TOKEN_KEY = "browser-intelligence:app-lock-token";

export function appLockToken() {
  try {
    return sessionStorage.getItem(APP_LOCK_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

/** Join the base URL with an absolute API path. Exported for tests + downloads. */
export function apiUrl(path) {
  return `${API_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Normalised transport error.
 *
 * FastAPI reports problems as `{detail: "..."}` for plain errors and as
 * `{detail: [{loc, msg, type}]}` for 422 validation failures; the backend also
 * emits `{error: {code, message, details}}` from its exception handlers. All
 * three shapes are collapsed into `message` + `fields` so the UI never has to
 * guess which one arrived.
 */
export class ApiError extends Error {
  constructor(message, { status = 0, code = null, detail = null, fields = null, url = null, cause = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.fields = fields;
    this.url = url;
    this.cause = cause;
  }

  /** True for "we could not talk to the server at all" (network/CORS/abort). */
  get isNetworkError() {
    return this.status === 0;
  }

  get isNotFound() {
    return this.status === 404;
  }

  get isValidationError() {
    return this.status === 422;
  }
}

/** Translate a Response body into an ApiError, whatever error shape it uses. */
async function toApiError(response, url) {
  let payload; // deliberately unset: the parse below may leave it undefined
  const text = await response.text().catch(() => "");
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null; // HTML error page, proxy 502 body, empty body, ...
  }

  let message = text ? text.slice(0, 400) : `${response.status} ${response.statusText || "Error"}`;
  let fields = null;
  let code = payload?.code ?? null;

  if (payload && typeof payload === "object") {
    if (typeof payload.detail === "string") {
      message = payload.detail;
    } else if (Array.isArray(payload.detail)) {
      // 422: pick apart each issue into "field -> message" plus a summary line.
      fields = {};
      for (const issue of payload.detail) {
        const where = (issue.loc ?? []).filter((p) => p !== "body").join(".");
        if (where) fields[where] = issue.msg ?? "Invalid value";
      }
      message = payload.detail.map((i) => i.msg).filter(Boolean).join("; ") || message;
    } else if (payload.error && typeof payload.error === "object") {
      message = payload.error.message ?? message;
      code = payload.error.code ?? code;
      fields = payload.error.details ?? null;
    } else if (typeof payload.message === "string") {
      message = payload.message;
    }
  }

  // A proxy that cannot reach uvicorn answers with 502 + our own JSON note;
  // surface it verbatim because it is far more useful than "Bad Gateway".
  return new ApiError(message, { status: response.status, code, detail: payload, fields, url });
}

/**
 * Compose an abort signal with a timeout without assuming `AbortSignal.any`
 * exists (jsdom and older Safari do not have it).
 *
 * @returns {{signal: AbortSignal, dispose: () => void}}
 */
function withTimeout(ms, external) {
  const controller = new AbortController();
  const timer = ms > 0 ? setTimeout(() => controller.abort(new DOMException(`timeout after ${ms}ms`, "TimeoutError")), ms) : null;
  const onExternalAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    dispose() {
      if (timer) clearTimeout(timer);
      external?.removeEventListener?.("abort", onExternalAbort);
    },
  };
}

/**
 * Core request helper.
 *
 * @param {string} path        Absolute path beginning with `/api`.
 * @param {object} [options]
 * @param {"GET"|"POST"|"PATCH"|"PUT"|"DELETE"} [options.method="GET"]
 * @param {object|FormData} [options.body]     JSON-serialised unless FormData.
 * @param {Record<string, unknown>} [options.params] Query string; nullish/empty values are skipped,
 *                                                   arrays are comma-joined (what the backend expects for `tags`).
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeout=30000]     0 disables the client-side timeout.
 * @param {boolean} [options.raw=false]        Return the `Response` (used by `/export`).
 * @returns {Promise<any>} Parsed JSON (or `null` for 204/empty bodies).
 */
export async function apiFetch(path, options = {}) {
  const { method = "GET", body, params, signal, timeout = 30_000, raw = false, headers } = options;

  let url = apiUrl(path);
  const query = buildQuery(params);
  if (query) url += (url.includes("?") ? "&" : "?") + query;

  const { signal: composed, dispose } = withTimeout(timeout, signal);
  let response;
  try {
    response = await fetch(url, {
      method,
      signal: composed,
      headers: {
        accept: "application/json",
        ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}),
        ...(appLockToken() ? { "x-app-lock": appLockToken() } : {}),
        ...headers,
      },
      body: body instanceof FormData ? body : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    dispose();
    if (error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new ApiError(
        error?.name === "TimeoutError"
          ? `The request timed out after ${Math.round(timeout / 1000)}s. The server may be busy embedding documents.`
          : "Request cancelled.",
        { code: error.name === "TimeoutError" ? "timeout" : "aborted", url },
      );
    }
    throw new ApiError(
      API_BASE
        ? `Cannot reach the API at ${API_BASE}. Is the backend running, and does CORS_ORIGINS include this origin?`
        : "Cannot reach the API on this origin. Start the backend (uvicorn on :8003) or set VITE_PROXY_TARGET.",
      { cause: error, url },
    );
  }
  dispose();

  if (raw) {
    if (!response.ok) throw await toApiError(response, url);
    return response;
  }
  if (!response.ok) throw await toApiError(response, url);
  if (response.status === 204) return null;

  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new ApiError("The API replied with a non-JSON body (is the request being proxied to the frontend dev server?).", {
      status: response.status,
      cause: error,
      url,
    });
  }
}

/** Build a query string, dropping empty values and joining arrays with commas. */
export function buildQuery(params) {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    // Only truly-absent values are dropped: `0` and `false` are meaningful here
    // (top_k=0 is invalid, but hybrid=false is the whole point of a toggle).
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) {
      if (value.length) search.set(key, value.join(","));
      continue;
    }
    search.set(key, String(value));
  }
  return search.toString();
}

// --------------------------------------------------------------------------- //
// Endpoints. Grouped by resource, mirroring the backend routers, so a caller
// reads `documentsApi.list(...)` instead of remembering routes.
// Each literal path below is asserted against the backend OpenAPI document by
// `scripts/check_api_paths.mjs` - add a call here and it fails if the route
// does not exist.
// --------------------------------------------------------------------------- //

export const healthApi = {
  /**
   * Liveness plus per-subsystem checks (database / embeddings / llm).
   * `fresh: true` asks the backend to bypass its 20s probe cache - used by the
   * badge's manual refresh so a just-started Ollama is picked up immediately.
   */
  check: (params) => apiFetch("/api/health", { params }),
  /** Runtime configuration as the server sees it (never exposes secrets). */
  config: () => apiFetch("/api/config"),
};

export const authApi = {
  /** Exchange the app-lock passphrase for a session token (U-SEC-13). */
  unlock: (passphrase) => apiFetch("/api/auth/unlock", { method: "POST", body: { passphrase } }),
};

export const statsApi = {
  overview: () => apiFetch("/api/stats"),
};

export const auditApi = {
  /** Recent corpus actions (deletes, restores, re-indexes...), newest first. */
  list: (params) => apiFetch("/api/audit", { params }),
};

export const activityApi = {
  /** Unified timeline (F-UX-15): saves, imports, questions, answers, jobs, actions. */
  list: (params) => apiFetch("/api/activity", { params }),
};

export const neverSaveApi = {
  /** Do-not-save host patterns (F-SAFE-02), enforced server-side on every save. */
  list: () => apiFetch("/api/never-save"),
  create: (pattern) => apiFetch("/api/never-save", { method: "POST", body: { pattern } }),
  remove: (id) => apiFetch(`/api/never-save/${id}`, { method: "DELETE" }),
  check: (url) => apiFetch("/api/never-save/check", { method: "POST", body: { url } }),
};

export const securityApi = {
  /** Secrets sanity findings for the .env in use (F-SAFE-05). */
  envCheck: () => apiFetch("/api/security/env-check"),
};

export const webhooksApi = {
  /** Outbound webhook subscriptions (F-DEV-07). */
  list: () => apiFetch("/api/webhooks"),
  create: (payload) => apiFetch("/api/webhooks", { method: "POST", body: payload }),
  update: (id, patch) => apiFetch(`/api/webhooks/${id}`, { method: "PATCH", body: patch }),
  remove: (id) => apiFetch(`/api/webhooks/${id}`, { method: "DELETE" }),
  test: (id) => apiFetch(`/api/webhooks/${id}/test`, { method: "POST" }),
};

export const sampleApi = {
  /** Starter corpus (F-USR-06): status / load-or-refresh / remove. */
  status: () => apiFetch("/api/sample"),
  load: () => apiFetch("/api/sample/load", { method: "POST", timeout: 0 }),
  remove: () => apiFetch("/api/sample/remove", { method: "POST" }),
};

export const providersApi = {
  /**
   * Which provider each arm uses, whether it is reachable, which Ollama models are
   * installed, and how much of the corpus predates the current vector space.
   * `probe: true` adds a live generation + embed (one call each) - a button, not a poll.
   */
  get: (params) => apiFetch("/api/providers", { params }),
  /**
   * The model catalog: which chat/embedding/reranker options the backend offers
   * (from its environment, never hardcoded here), which is current, and - for
   * embeddings - each option's native width so the UI can warn about re-indexing.
   */
  models: (params) => apiFetch("/api/providers/models", { params }),
  /**
   * Switch arms on the running process. `require_ready` makes an unreachable Ollama a
   * 409 instead of a working-looking-but-broken setup; nothing is ever written to .env.
   */
  set: (payload, params) => apiFetch("/api/providers", { method: "POST", body: payload, params, timeout: 120_000 }),
};

export const ingestApi = {
  /** Full ingestion request - what the Chrome extension posts. */
  page: (payload) => apiFetch("/api/ingest", { method: "POST", body: payload, timeout: 120_000 }),
  url: (payload) => apiFetch("/api/ingest/url", { method: "POST", body: payload, timeout: 120_000 }),
  text: (payload) => apiFetch("/api/ingest/text", { method: "POST", body: payload, timeout: 120_000 }),
  bulk: (payload) => apiFetch("/api/ingest/bulk", { method: "POST", body: payload, timeout: 120_000 }),
  /** Dropped files (F-UX-05): multipart `files` + optional comma-separated `tags` form field. */
  files: (formData) => apiFetch("/api/ingest/file", { method: "POST", body: formData, timeout: 0 }),
  /** Browser bookmark export (.html) import (F-USR-05): multipart `file`. */
  bookmarks: (formData) => apiFetch("/api/ingest/bookmarks", { method: "POST", body: formData, timeout: 0 }),
  job: (jobId) => apiFetch(`/api/ingest/status/${jobId}`),
  jobs: (params) => apiFetch("/api/ingest/jobs", { params }),
};

export const collectionsApi = {
  list: () => apiFetch("/api/collections"),
  create: (payload) => apiFetch("/api/collections", { method: "POST", body: payload }),
  update: (id, patch) => apiFetch(`/api/collections/${id}`, { method: "PATCH", body: patch }),
  remove: (id) => apiFetch(`/api/collections/${id}`, { method: "DELETE" }),
};

export const savedViewsApi = {
  list: () => apiFetch("/api/saved-views"),
  create: (payload) => apiFetch("/api/saved-views", { method: "POST", body: payload }),
  remove: (id) => apiFetch(`/api/saved-views/${id}`, { method: "DELETE" }),
};

export const documentsApi = {
  list: (params) => apiFetch("/api/documents", { params }),
  get: (id) => apiFetch(`/api/documents/${id}`),
  preview: (id, params) => apiFetch(`/api/documents/${id}/preview`, { params }),
  summary: () => apiFetch("/api/documents/stats/summary"),
  update: (id, patch) => apiFetch(`/api/documents/${id}`, { method: "PATCH", body: patch }),
  /** Soft-delete by default (Trash, restorable); permanent=true erases for good. */
  remove: (id, permanent = false) =>
    apiFetch(`/api/documents/${id}`, { method: "DELETE", params: permanent ? { permanent: true } : undefined }),
  removeMany: (ids, permanent = false) =>
    apiFetch("/api/documents/delete", { method: "POST", body: permanent ? { ids, permanent: true } : { ids } }),
  /**
   * Bulk "move into a collection": a selection (`ids`) or the whole corpus
   * (`all`). Each document leaves every other collection, so the destination is
   * the only one it belongs to afterwards.
   */
  moveMany: (payload) => apiFetch("/api/documents/move-collection", { method: "POST", body: payload }),
  copyMany: (payload) => apiFetch("/api/documents/copy-collection", { method: "POST", body: payload }),
  restoreMany: (ids) => apiFetch("/api/documents/restore", { method: "POST", body: { ids } }),
  reindex: (id) => apiFetch(`/api/documents/${id}/reindex`, { method: "POST", timeout: 0 }),
  /** Bulk re-index: explicit ids (selection) or no ids = whole corpus (re-embed). */
  reindexCorpus: (ids) => apiFetch("/api/documents/reindex", { method: "POST", body: ids ? { ids } : {}, timeout: 0 }),
  /** Whole-corpus export/import (U-DATA-04): JSON with chunk text, no embeddings. */
  exportCorpus: () => apiFetch("/api/documents/export", { timeout: 0 }),
  importCorpus: (payload) => apiFetch("/api/documents/import", { method: "POST", body: payload, timeout: 0 }),
  /** Passphrase-encrypted corpus export/import (F-SAFE-04). */
  exportCorpusEncrypted: (passphrase) =>
    apiFetch("/api/documents/export/encrypted", { method: "POST", body: { passphrase }, timeout: 0 }),
  importCorpusEncrypted: (payload) =>
    apiFetch("/api/documents/import/encrypted", { method: "POST", body: payload, timeout: 0 }),
  /** Guarded delete-everything (U-DATA-07): soft (Trash) unless permanent. */
  deleteAll: (permanent = false) =>
    apiFetch("/api/documents/delete-all", { method: "POST", body: { confirm: true, permanent } }),
};

export const searchApi = {
  /** Hybrid semantic + keyword search over chunks. */
  hybrid: (payload) => apiFetch("/api/search", { method: "POST", body: payload }),
  get: (params) => apiFetch("/api/search", { params }),
};

export const chatApi = {
  /** One-shot answer. The UI prefers the stream; this backs retries + tests. */
  ask: (payload) => apiFetch("/api/chat", { method: "POST", body: payload, timeout: 180_000 }),
  /** Retrieval-only preview (no tokens spent). */
  preview: (payload) => apiFetch("/api/chat/preview", { method: "POST", body: payload }),
  /** POST stream; the frame reader lives in lib/sse.js. */
  streamUrl: () => apiUrl("/api/chat/stream"),
  /**
   * Transcribe a recorded clip (chat mic). Send `multipart/form-data` with the
   * audio under `file`; returns the transcript text for the composer.
   */
  transcribe: (formData) => apiFetch("/api/chat/transcribe", { method: "POST", body: formData, timeout: 120_000 }),
};

export const conversationsApi = {
  list: (params) => apiFetch("/api/conversations", { params }),
  create: (payload) => apiFetch("/api/conversations", { method: "POST", body: payload }),
  get: (id) => apiFetch(`/api/conversations/${id}`),
  update: (id, patch) => apiFetch(`/api/conversations/${id}`, { method: "PATCH", body: patch }),
  remove: (id) => apiFetch(`/api/conversations/${id}`, { method: "DELETE" }),
  messages: (id, params) => apiFetch(`/api/conversations/${id}/messages`, { params }),
  clear: (id) => apiFetch(`/api/conversations/${id}/messages`, { method: "DELETE" }),
  /** F-UX-08: rate one answer ("up" | "down" | "wrong_citation" | null to clear). */
  feedback: (id, messageId, payload) =>
    apiFetch(`/api/conversations/${id}/messages/${messageId}/feedback`, { method: "POST", body: payload }),
  /** F-UX-09: suggested follow-up questions for one answer. */
  suggestions: (id, messageId) => apiFetch(`/api/conversations/${id}/messages/${messageId}/suggestions`),
  rename: (id, title) => apiFetch(`/api/conversations/${id}/title`, { method: "POST", body: { title } }),
  ask: (id, payload) => apiFetch(`/api/conversations/${id}/chat`, { method: "POST", body: payload, timeout: 180_000 }),
};

export const docsApi = {
  /** The repository's root Markdown files (name + title + blurb) for the Docs dock. */
  list: () => apiFetch("/api/docs"),
  /** One document's raw Markdown text. */
  get: (name) => apiFetch(`/api/docs/${name}`),
};

/** Triggers a browser download of the conversation transcript. */
export async function downloadConversation(id, format = "markdown") {
  const response = await apiFetch(`/api/conversations/${id}/export`, { params: { format }, raw: true });
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const suggested = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = suggested || `conversation-${id.slice(0, 8)}.${format === "json" ? "json" : "md"}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Revoke on the next tick so Safari has started the download first.
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** F-UX-11: download one answer (Markdown by default) with its sources. */
export async function downloadAnswer(conversationId, messageId, format = "markdown") {
  const response = await apiFetch(`/api/conversations/${conversationId}/messages/${messageId}/export`, {
    params: { format },
    raw: true,
  });
  const blob = await response.blob();
  const disposition = response.headers.get("content-disposition") ?? "";
  const suggested = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = suggested || `answer.${format === "json" ? "json" : "md"}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
