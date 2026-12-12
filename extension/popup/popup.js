/**
 * Popup logic.
 *
 * Two rules shape this file:
 *   - No network here. Anything that talks to the API goes through the service
 *     worker, which is also what keeps a save alive after the popup closes.
 *   - No innerHTML with page-derived data. Titles and error strings come from
 *     arbitrary websites, so everything is built with textContent / createElement.
 */
import { flattenFolders, getBookmarkTree } from "../shared/bookmarks.js";
import { extractPage } from "../shared/extract.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** Unwrap the worker's `{ok, result} | {ok:false, error}` envelope into a throw. */
async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response) throw new Error("The background worker did not answer. Reload the extension from chrome://extensions.");
  if (!response.ok) throw new Error(response.error ?? "Unknown error");
  return response.result;
}

const state = {
  settings: null,
  history: [],
  pending: [],
  tab: null,
  preview: null, // the read-only scrape of the active tab
  saveableTabs: [],
  bookmarkFolders: [],
  bookmarkError: "",
  bookmarksLoaded: false,
  busy: false,
};

/* ------------------------------------------------------------------ rendering */

function status(message, kind = "idle") {
  const node = $("status");
  node.textContent = message ?? "";
  node.dataset.kind = message ? kind : "idle";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

function setBusy(busy, label = "Working...") {
  state.busy = busy;
  for (const id of ["save-page", "save-selection", "save-tabs", "url-form"]) {
    const node = $(id);
    if (node) node.disabled = busy || node.dataset.disabled === "true";
  }
  for (const button of document.querySelectorAll(".bm-import")) {
    button.disabled = busy || button.dataset.empty === "true";
  }
  $("save-page").querySelector(".btn-label").textContent = busy ? label : "Save this page";
  status(busy ? label : "", "busy");
}

function renderHeader() {
  $("open-dashboard").href = state.settings?.dashboardUrl || "#";
  $("open-options").href = chrome.runtime.getURL("options/options.html");
}

function renderPageCard() {
  const preview = state.preview;
  const tab = state.tab;
  $("page-title").textContent = tab?.title || "No readable tab";
  const meta = [];
  if (tab?.url) meta.push(new URL(tab.url).hostname.replace(/^www\./, ""));
  if (preview) meta.push(`${preview.wordCount.toLocaleString()} words`);
  if (preview?.byline) meta.push(`by ${preview.byline.slice(0, 40)}`);
  $("page-meta").textContent = meta.join(" · ");

  const flags = $("page-flags");
  flags.replaceChildren();
  flags.hidden = !preview;
  if (!preview) return;

  if (preview.rootSelector && preview.rootSelector !== "body") flags.append(el("li", null, `content: <${preview.rootSelector}>`));
  else flags.append(el("li", "warn", "no article container found - will index the whole body"));
  if (preview.truncated) flags.append(el("li", "warn", `truncated to ${Math.round(state.settings.maxHtmlChars / 1000)}k chars (raise the limit in options)`));
  if (preview.url !== preview.finalUrl) flags.append(el("li", null, "canonical URL differs - saving the canonical one"));

  $("save-page-sub").textContent = preview.text ? `${(preview.html || preview.text).length.toLocaleString()} chars of content` : "";
}

function renderSelectionAndTabs() {
  const selection = state.preview?.selection ?? "";
  const selectionButton = $("save-selection");
  selectionButton.disabled = selection.trim().length < 20 || state.busy;
  selectionButton.dataset.disabled = String(selectionButton.disabled);
  $("sel-count").textContent = selection ? ` (${selection.trim().split(/\s+/).length} words)` : "";

  $("tab-count").textContent = String(state.saveableTabs.length);
  const tabsButton = $("save-tabs");
  tabsButton.disabled = state.saveableTabs.length < 2 || state.busy;
  tabsButton.dataset.disabled = String(tabsButton.disabled);

  const tags = [
    state.settings.autoTags && state.tab?.url ? new URL(state.tab.url).hostname.replace(/^www\./, "") : "",
    ...(state.settings.defaultTags ? state.settings.defaultTags.split(",").map((t) => t.trim()) : []),
  ].filter(Boolean);
  $("tag-hint").textContent = tags.length ? `Also added automatically: ${tags.join(", ")}` : "No tags will be added unless you type some.";
}

const STATUS_WORDS = {
  queued: "queued",
  pending: "queued",
  running: "indexing",
  processing: "indexing",
  embedded: "indexing",
  completed: "saved",
  partial: "partial",
  failed: "failed",
  cancelled: "cancelled",
  unreachable: "unreachable",
  unknown: "unknown",
};

function renderHistory() {
  const list = $("history-list");
  list.replaceChildren();
  $("history-empty").hidden = state.history.length > 0;

  for (const item of state.history.slice(0, 12)) {
    const row = el("li");
    row.append(el("span", "h-title", item.title || item.url || "(untitled)"));

    const pill = el("span", `pill pill-${item.status ?? "queued"}`);
    pill.append(STATUS_WORDS[item.status] ?? item.status ?? "queued");
    if (typeof item.percent === "number" && item.percent > 0 && item.percent < 100) pill.append(el("span", "pct", ` ${item.percent}%`));
    row.append(pill);

    row.append(el("span", "h-host", `${item.kind === "note" ? "note" : item.kind === "url" ? "url" : item.kind === "bulk" ? "bulk" : "page"} · ${timeAgo(item.at)}`));
    if (item.duplicateOf) row.append(el("span", "h-host", `already saved as ${String(item.duplicateOf).slice(0, 8)}`));
    if (item.error) row.append(el("span", "h-error", String(item.error)));
    list.append(row);
  }
}

function timeAgo(ms) {
  if (!ms) return "just now";
  const seconds = Math.max(1, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

/* ------------------------------------------------------------ bookmark folders */

function renderBookmarkFolders() {
  const list = $("bm-list");
  list.replaceChildren();
  const query = $("bm-filter").value.trim().toLowerCase();
  const visible = state.bookmarkFolders.filter(
    (folder) => !query || folder.title.toLowerCase().includes(query) || folder.path.join(" / ").toLowerCase().includes(query),
  );

  for (const folder of visible) {
    const row = el("div", "bm-row");
    row.setAttribute("role", "listitem");
    row.style.paddingLeft = `${Math.min(folder.depth, 6) * 12}px`;

    const info = el("div", "bm-info");
    info.append(el("span", "bm-name", folder.title));
    const parent = folder.path.slice(0, -1).filter(Boolean).join(" / ");
    if (parent) info.append(el("span", "bm-path", parent));
    row.append(info);

    row.append(el("span", "bm-count", `${folder.urlCount} link${folder.urlCount === 1 ? "" : "s"}`));

    const button = el("button", "bm-import", "Import");
    button.type = "button";
    button.dataset.folderId = folder.id;
    button.dataset.empty = String(folder.urlCount === 0);
    button.disabled = state.busy || folder.urlCount === 0;
    row.append(button);
    list.append(row);
  }

  const empty = $("bm-empty");
  empty.hidden = visible.length > 0;
  if (!visible.length) {
    empty.textContent = state.bookmarkError
      ? state.bookmarkError
      : state.bookmarkFolders.length
        ? "No folders match that filter."
        : "No bookmark folders with links found yet.";
  }
  $("bm-filter").hidden = state.bookmarkFolders.length <= 6;
}

/**
 * Reading the tree is local and cheap, so it is refreshed whenever the section
 * is opened (bookmarks can change while the popup is alive).
 */
async function loadBookmarkFolders() {
  try {
    const tree = await getBookmarkTree();
    state.bookmarkFolders = flattenFolders(tree).filter((folder) => folder.urlCount > 0);
    state.bookmarkError = "";
  } catch (error) {
    state.bookmarkFolders = [];
    state.bookmarkError = String(error?.message ?? error);
  }
  state.bookmarksLoaded = true;
  renderBookmarkFolders();
}

/* -------------------------------------------------------------------- loading */

async function loadActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tab = tab ? { id: tab.id, url: tab.url, title: tab.title } : null;

  const all = await chrome.tabs.query({ currentWindow: true });
  state.saveableTabs = all.filter((candidate) => candidate.id !== tab?.id && /^https?:\/\//.test(candidate.url ?? ""));

  // A read-only scrape, so the popup can promise "this is what will be saved".
  // It runs here (not in the worker) because it touches the page, not the API.
  state.preview = null;
  if (state.tab?.id && /^https?:\/\//.test(state.tab.url ?? "")) {
    try {
      const injection = await chrome.scripting.executeScript({
        target: { tabId: state.tab.id },
        func: extractPage,
        args: [{ capture: state.settings.capture, maxChars: state.settings.maxHtmlChars }],
      });
      state.preview = injection?.[0]?.result ?? null;
    } catch {
      state.preview = null; // restricted page; the save button will explain on click
    }
  }
}

async function refresh({ scrapeTab = true } = {}) {
  const snapshot = await send("GET_SNAPSHOT");
  state.settings = snapshot.settings;
  applyTheme(state.settings.theme);
  state.history = snapshot.history;
  state.pending = snapshot.pending ?? [];
  if (scrapeTab) await loadActiveTab();

  renderHeader();
  renderPageCard();
  renderSelectionAndTabs();
  renderHistory();
  if (!state.bookmarksLoaded) await loadBookmarkFolders();
  else renderBookmarkFolders();

  $("tag-input").placeholder = state.settings.defaultTags ? `default: ${state.settings.defaultTags}` : "research, to-read";

  const dot = $("health-dot");
  try {
    const result = await send("TEST_CONNECTION", { base: state.settings.apiBase });
    dot.className = `dot ${result.ok ? "dot-ok" : "dot-bad"}`;
    dot.title = result.ok ? `Backend reachable at ${result.target}` : "Backend not reachable - check the API URL in options";
    if (!result.ok) status("The backend did not answer. Open options and test the connection.", "error");
  } catch (error) {
    dot.className = "dot dot-bad";
    dot.title = error.message;
    status(error.message, "error");
  }
}

/* --------------------------------------------------------------------- events */

function tagList() {
  return $("tag-input")
    .value.split(/[,\n]/)
    .map((tag) => tag.trim())
    .filter(Boolean);
}

async function guard(action, busyLabel) {
  if (state.busy) return;
  setBusy(true, busyLabel);
  try {
    const result = await action();
    setBusy(false);
    return result;
  } catch (error) {
    setBusy(false);
    status(error.message, "error");
    renderHistory();
    return null;
  }
}

$("save-page").addEventListener("click", () => {
  if (!state.tab?.id) return status("No active tab to save.", "error");
  void guard(async () => {
    const result = await send("SAVE_TAB", { tabId: state.tab.id, tags: tagList() });
    status(
      result.duplicate
        ? "Already in your library - the previous copy was reused."
        : `Queued: ${result.chunks ?? 0} chunks. Indexing continues in the background.`,
      "ok",
    );
    await refresh({ scrapeTab: false });
  }, "Saving page...");
});

$("open-dashboard").addEventListener("click", (event) => {
  event.preventDefault();
  const url = $("open-dashboard").href;
  if (url && url !== "#") chrome.tabs.create({ url });
});

$("save-selection").addEventListener("click", () => {
  void guard(async () => {
    const result = await send("SAVE_NOTE", {
      text: state.preview?.selection,
      title: state.preview ? `${state.preview.title} - selection` : "Selection",
      url: state.preview?.url ?? state.tab?.url,
      tags: tagList(),
    });
    status(`Saved ${result.chunks ?? 0} chunk(s) as a note.`, "ok");
    await refresh({ scrapeTab: false });
  }, "Saving selection...");
});

$("save-tabs").addEventListener("click", async () => {
  const count = state.saveableTabs.length;
  // Bulk saving is the one action worth a second look: it costs API calls and
  // embedding tokens for pages the user may not have meant to keep.
  if (state.settings.confirmBulk && count > 3 && !window.confirm(`Save all ${count} other tabs in this window?`)) return;

  await guard(async () => {
    const result = await send("SAVE_TABS", { tabIds: state.saveableTabs.map((tab) => tab.id), tags: tagList() });
    const rejected = (result.rejected ?? []).length;
    status(`Queued ${result.accepted} tab(s)${rejected ? `; ${rejected} skipped` : ""}.`, rejected ? "error" : "ok");
    await refresh({ scrapeTab: false });
  }, `Saving ${count} tabs...`);
});

$("url-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const url = $("url-input").value.trim();
  if (!/^https?:\/\//.test(url)) return status("Enter a full http(s) URL.", "error");
  await guard(async () => {
    const result = await send("SAVE_URL", { url, tags: tagList() });
    status(result.duplicate ? "That URL is already saved." : `Fetching and indexing ${new URL(url).hostname}.`, "ok");
    $("url-input").value = "";
    await refresh({ scrapeTab: false });
  }, "Queueing URL...");
});

$("bookmark-import").addEventListener("toggle", () => {
  if ($("bookmark-import").open) void loadBookmarkFolders();
});

$("bm-filter").addEventListener("input", renderBookmarkFolders);

$("bm-list").addEventListener("click", (event) => {
  const button = event.target.closest(".bm-import");
  if (!button || state.busy) return;
  const folder = state.bookmarkFolders.find((item) => item.id === button.dataset.folderId);
  if (!folder) return;
  // A folder import is many fetches + embeddings; make the large case explicit.
  if (folder.urlCount > 50 && !window.confirm(`Import ${folder.urlCount} bookmarks from "${folder.title}"? They are fetched and embedded in the background and can take a while.`)) {
    return;
  }
  void (async () => {
    const result = await guard(
      () => send("IMPORT_BOOKMARK_FOLDER", { folderId: folder.id }),
      `Importing "${folder.title}"...`,
    );
    if (!result) return;
    const skipped = Number(result.blocked) || 0;
    status(
      `Queued ${result.queued} bookmark(s) for indexing${skipped ? `; ${skipped} skipped (never-save)` : ""}. Watch the Library for progress.`,
      "ok",
    );
  })();
});

$("refresh").addEventListener("click", () => void guard(() => refresh(), "Refreshing..."));

$("clear-history").addEventListener("click", async () => {
  await chrome.storage.local.set({ history: [] });
  state.history = [];
  renderHistory();
  status("Cleared the local save log (your documents are untouched).");
});

$("tag-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    $("save-page").click();
  }
});

// The worker owns the polling; this listener is how the popup learns that a job
// finished while it was open.
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "JOBS_CHANGED") {
    send("GET_SNAPSHOT")
      .then((snapshot) => {
        state.history = snapshot.history;
        state.pending = snapshot.pending ?? [];
        renderHistory();
        if (!state.pending.length && !state.busy) status("All queued saves finished.", "ok");
      })
      .catch(() => {
        if (!state.busy) status("Could not refresh save status.", "error");
      });
  }
});

refresh().catch((error) => status(error.message, "error"));
