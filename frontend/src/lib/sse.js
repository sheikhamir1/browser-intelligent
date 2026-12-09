/**
 * Server-Sent Events over `fetch`.
 *
 * `EventSource` cannot POST, and the chat endpoint needs a body (question,
 * conversation scope, retrieval overrides), so the stream is consumed manually:
 * `fetch` -> `response.body.getReader()` -> TextDecoder -> frame parser.
 *
 * The backend frames (`app/api/routers/chat.py`) are:
 *
 *   event: <type>\ndata: {"type":"<type>", ...}\n\n
 *
 * plus `: ping` comment frames as heartbeats while the model thinks. Both the
 * `event:` line and the `type` inside the JSON are honoured, and anything the
 * server adds later is passed through untouched - the UI ignores what it does
 * not know, so a backend that grows a new event never breaks an old client.
 */

import { API_BASE, apiUrl, appLockToken } from "@/lib/api.js";

/**
 * Incremental SSE parser. Feed it decoded chunks; it calls `onEvent` once per
 * complete frame.
 *
 * @param {(event: {type: string} & Record<string, any>) => void} onEvent
 */
export function createSseParser(onEvent) {
  let buffer = "";

  function dispatch(rawFrame) {
    const frame = rawFrame.replace(/\r\n/g, "\n");
    if (!frame.trim()) return;

    let eventType = "message";
    const dataLines = [];
    for (const line of frame.split("\n")) {
      if (!line || line.startsWith(":")) continue; // heartbeat / comment
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") eventType = value.trim() || eventType;
      else if (field === "data") dataLines.push(value);
    }
    if (!dataLines.length) return;

    const data = dataLines.join("\n");
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      // A data frame that is not JSON (should not happen, but never kill the
      // stream over it): surface it as plain text so the UI can still show it.
      payload = { type: eventType === "token" ? "token" : eventType, content: data };
    }
    onEvent({ type: payload.type ?? eventType, ...payload });
  }

  return {
    push(chunk) {
      buffer += chunk;
      // A frame is terminated by a blank line. Keep the trailing partial frame.
      let index;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        dispatch(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
      }
    },
    /** Flush a frame the server never terminated (stream closed abruptly). */
    end() {
      if (buffer.trim()) dispatch(buffer);
      buffer = "";
    },
  };
}

/**
 * POST a chat question and stream the answer.
 *
 * @param {object} payload                 ChatRequest body (message, conversation_id, ...).
 * @param {object} handlers
 * @param {(event: object) => void} handlers.onEvent
 * @param {AbortSignal} [handlers.signal]
 * @returns {Promise<void>} resolves when the stream ends; rejects on transport failure.
 */
export async function streamChat(payload, { onEvent, signal } = {}) {
  const response = await fetch(apiUrl("/api/chat/stream"), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
      ...(appLockToken() ? { "x-app-lock": appLockToken() } : {}),
    },
    body: JSON.stringify(payload),
    signal,
    // "same-origin" is the default; explicit for clarity because API_BASE may be
    // absolute when VITE_API_URL is configured (then the backend's CORS must
    // allow the origin - see CORS_ORIGINS in .env).
    credentials: API_BASE ? "omit" : "same-origin",
  });

  if (!response.ok) {
    let detail = `The server refused the request (${response.status}).`;
    try {
      const body = await response.json();
      detail = typeof body?.detail === "string" ? body.detail : detail;
    } catch {
      /* keep the generic message */
    }
    throw new Error(detail);
  }
  if (!response.body) {
    // No readable body (old browser, or a proxy that swallowed it): nothing to
    // stream. The caller keeps whatever partial answer it has.
    return;
  }

  const reader = response.body.pipeThrough(new TextDecoderStream("utf-8")).getReader();
  const parser = createSseParser(onEvent);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      parser.push(value);
    }
    parser.end();
  } finally {
    // Cancelling on early abort (user pressed Stop) closes the HTTP connection,
    // which the backend notices and stops generating for.
    reader.cancel().catch(() => {});
  }
}
