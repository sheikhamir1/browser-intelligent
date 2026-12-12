/**
 * Bookmark-folder import helpers (U-EXT-05).
 *
 * Browsers never expose "right-click a bookmark folder -> run an extension", so
 * the popup lists the folder tree instead. These functions are pure and
 * Node-importable (unit tests); the browser-specific `chrome.bookmarks` read is
 * isolated in `getBookmarkTree`.
 *
 * The backend already parses the Netscape bookmark format that every browser
 * exports, so the worker turns a live folder subtree back into that HTML and
 * posts it to `POST /api/ingest/bookmarks` - no backend change needed.
 */

const HTTP_URL = /^https?:\/\//i;

/** The http(s) URL of a bookmark node, or "" for folders/unsupported schemes. */
export function urlOf(node) {
  const url = String(node?.url ?? "");
  return HTTP_URL.test(url) ? url : "";
}

function childrenOf(node) {
  return Array.isArray(node?.children) ? node.children : [];
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Unique http(s) URLs anywhere in `node`'s subtree (a bookmark node counts as one). */
export function collectUrls(node) {
  const seen = new Set();
  const walk = (current) => {
    if (!current) return;
    const url = urlOf(current);
    if (url) {
      seen.add(url);
      return;
    }
    for (const child of childrenOf(current)) walk(child);
  };
  walk(node);
  return [...seen];
}

export function countUrls(node) {
  return collectUrls(node).length;
}

/**
 * Flatten every real folder under `tree` (the root pseudo-folder is skipped).
 * Each entry: {id, title, path, depth, urlCount}; `path` includes the folder
 * itself, so the popup can show where it lives.
 */
export function flattenFolders(tree) {
  const out = [];
  const walk = (parent, parents, depth) => {
    for (const child of childrenOf(parent)) {
      if (urlOf(child)) continue; // a bookmark, not a folder
      if (!Array.isArray(child?.children)) continue;
      const title = String(child.title ?? "").trim() || "Bookmarks";
      const path = [...parents, title];
      out.push({ id: String(child.id), title, path, depth, urlCount: countUrls(child) });
      walk(child, path, depth + 1);
    }
  };
  // Chrome/Firefox return an array with one synthetic root (id "0", no title);
  // start below it. A single real folder passed in is listed itself.
  for (const root of Array.isArray(tree) ? tree : [tree]) {
    const synthetic = String(root?.id) === "0" || (!String(root?.title ?? "").trim() && Array.isArray(root?.children));
    walk(synthetic ? root : { children: [root] }, [], 0);
  }
  return out;
}

/**
 * Serialise a folder subtree as a Netscape bookmark file (Chrome/Firefox export
 * format). Folders become `<H3>` + `<DL>` so the backend's parser turns them
 * into tags. Only http(s) links are emitted, duplicates are dropped, and
 * `filterUrl` can veto individual URLs (the never-save list).
 */
export function folderToNetscapeHtml(node, { filterUrl = () => true } = {}) {
  const seen = new Set();
  const lines = [
    "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    "<TITLE>Bookmarks</TITLE>",
    "<H1>Bookmarks</H1>",
    "<DL><p>",
  ];

  const pushLink = (bookmark) => {
    const url = urlOf(bookmark);
    if (!url || seen.has(url) || !filterUrl(url)) return;
    seen.add(url);
    const title = String(bookmark.title ?? "").trim() || url;
    lines.push(`<DT><A HREF="${escapeHtml(url)}">${escapeHtml(title)}</A>`);
  };

  const renderChildren = (parent) => {
    for (const child of childrenOf(parent)) {
      if (urlOf(child)) {
        pushLink(child);
      } else if (Array.isArray(child?.children)) {
        const title = String(child.title ?? "").trim() || "Bookmarks";
        lines.push(`<DT><H3>${escapeHtml(title)}</H3>`, "<DL><p>");
        renderChildren(child);
        lines.push("</DL><p>");
      }
    }
  };

  if (urlOf(node)) {
    pushLink(node);
  } else {
    const title = String(node?.title ?? "").trim() || "Bookmarks";
    lines.push(`<DT><H3>${escapeHtml(title)}</H3>`, "<DL><p>");
    renderChildren(node);
    lines.push("</DL><p>");
  }
  lines.push("</DL><p>");
  return lines.join("\n");
}

/**
 * Read the live bookmark tree. Firefox exposes promise-based `browser.bookmarks`;
 * Chrome MV3 supports promises on `chrome.bookmarks` too. The callback branch is
 * a fallback for older Chrome builds only.
 */
export async function getBookmarkTree() {
  const api = globalThis.browser?.bookmarks?.getTree ? globalThis.browser.bookmarks : globalThis.chrome?.bookmarks;
  if (typeof api?.getTree !== "function") {
    throw new Error('The bookmarks API is unavailable. Grant the "bookmarks" permission and reload the extension.');
  }
  const maybePromise = api.getTree();
  if (maybePromise && typeof maybePromise.then === "function") return await maybePromise;
  return await new Promise((resolve, reject) => {
    api.getTree((tree) => {
      const error = globalThis.chrome?.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(tree);
    });
  });
}
