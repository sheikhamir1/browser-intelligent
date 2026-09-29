/**
 * API client tests: query building and error normalisation.
 *
 * These two are the client's only real logic (everything else is `fetch`), and
 * both are the kind of code that fails quietly: a wrong `undefined` filter sends
 * `?q=undefined`, and an unparsed 422 shows the user "Request failed" instead of
 * "tags: too many items".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, apiUrl, buildQuery, documentsApi, conversationsApi } from "@/lib/api.js";

const jsonResponse = (body, init = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });

describe("buildQuery", () => {
  it("drops empty values and keeps explicit false/zero", () => {
    expect(buildQuery({ q: "", status: null, limit: 0, hybrid: false })).toBe("limit=0&hybrid=false");
  });

  it("comma-joins arrays, matching the backend's tags filter", () => {
    expect(buildQuery({ tags: ["ml", "rag"] })).toBe("tags=ml%2Crag");
  });

  it("returns an empty string for no params", () => {
    expect(buildQuery(undefined)).toBe("");
  });
});

describe("apiUrl", () => {
  it("is same-origin when VITE_API_URL is empty", () => {
    expect(apiUrl("/api/health")).toBe("/api/health");
    expect(apiUrl("api/health")).toBe("/api/health");
  });
});

describe("apiFetch error handling", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("flattens a 422 detail array into a message and a field map", async () => {
    fetch.mockResolvedValue(
      jsonResponse(
        { detail: [{ loc: ["body", "tags"], msg: "List should have at most 12 items", type: "too_long" }] },
        { status: 422 },
      ),
    );

    const error = await documentsApi.update("doc-1", { tags: new Array(13).fill("x") }).catch((value) => value);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(422);
    expect(error.isValidationError).toBe(true);
    expect(error.message).toContain("at most 12 items");
    expect(error.fields).toEqual({ tags: "List should have at most 12 items" });
  });

  it("understands the {error:{code,message}} shape from the exception handlers", async () => {
    fetch.mockResolvedValue(jsonResponse({ error: { code: "not_found", message: "Document x not found", details: { hint: "deleted" } } }, { status: 404 }));

    const error = await documentsApi.get("x").catch((value) => value);
    expect(error.status).toBe(404);
    expect(error.isNotFound).toBe(true);
    expect(error.code).toBe("not_found");
    expect(error.message).toBe("Document x not found");
  });

  it("reports an unreachable backend with actionable text, not a bare TypeError", async () => {
    fetch.mockRejectedValue(new TypeError("Failed to fetch"));
    const error = await conversationsApi.list().catch((value) => value);
    expect(error.isNetworkError).toBe(true);
    expect(error.message).toMatch(/Cannot reach the API/);
  });

  it("survives a non-JSON body (an HTML error page from a proxy)", async () => {
    fetch.mockResolvedValue(new Response("<html>502 Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    const error = await documentsApi.list().catch((value) => value);
    expect(error.message).toContain("502 Bad Gateway");
  });

  it("returns null for 204 and parses JSON otherwise", async () => {
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(documentsApi.remove("doc-1")).resolves.toBeNull();

    fetch.mockResolvedValue(jsonResponse({ items: [], total: 0 }));
    await expect(documentsApi.list({ limit: 1 })).resolves.toEqual({ items: [], total: 0 });
  });

  it("sends a JSON body for writes and omits it for reads", async () => {
    fetch.mockResolvedValue(jsonResponse({ id: "c1" }));
    await conversationsApi.create({ title: "Hello" });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("/api/conversations");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ title: "Hello" });
    expect(init.headers["content-type"]).toBe("application/json");

    fetch.mockResolvedValue(jsonResponse({ items: [] }));
    await conversationsApi.list({ limit: 5 });
    expect(fetch.mock.calls[1][1].method).toBe("GET");
    expect(fetch.mock.calls[1][0]).toBe("/api/conversations?limit=5");
  });
});
