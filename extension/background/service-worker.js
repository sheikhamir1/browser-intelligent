/**
 * MV3 service worker: the only place in the extension that talks to the API.
 *
 * Responsibilities, and why they live here rather than in the popup:
 *   1. **Network.** A fetch from an extension context uses the extension's host
 *      permissions, so it works against a backend that sends no CORS headers.
 *      The popup would be subject to CORS.
 *   2. **Lifetime.** A save keeps running after the popup closes: the popup is
 *      killed the moment it loses focus, so if *it* owned the polling loop the
 *      progress would vanish. The worker owns it and keeps the badge in sync.
 *   3. **Recovery.** Worker restarts are normal in MV3, so the set of unfinished
 *      jobs is persisted in `chrome.storage.session` and re-adopted on startup -
 *      a save never gets stuck at "queued" because the worker blinked.
 */
import { api } from "../shared/api.js";
import { countUrls, folderToNetscapeHtml, getBookmarkTree } from "../shared/bookmarks.js";
import { buildTags, getHistory, getSettings, hostOf, isNeverSaveHost, saveSettings, setAppLockToken, truncate, upsertHistory } from "../shared/defaults.js";
import { extractPage } from "../shared/extract.js";

const POLL_MS = 1_200;
const POLL_GIVEUP_AFTER = 15 * 60 * 1000; // 15 minutes per job, then stop hammering
const SESSION_KEY = "pendingJobs";

/** jobId -> {attempts, firstSeenAt}. Kept in memory and mirrored to storage.session. */
let pending = new Map();
let pollTimer = null;

/* ------------------------------------------------------------------ job state */

async function loadPending() {
  const { [SESSION_KEY]: stored } = await chrome.storage.session.get(SESSION_KEY);
  pending = new Map(Object.entries(stored ?? {}));
}

async function persistPending() {
  await chrome.storage.session.set({ [SESSION_KEY]: Object.fromEntries(pending) });
}

async function trackJob(jobId, meta = {}) {
  if (!jobId) return;
  pending.set(jobId, { ...meta, firstSeenAt: pending.get(jobId)?.firstSeenAt ?? Date.now(), attempts: 0 });
  await persistPending();
  await updateBadge();
  startPolling();
}

async function untrackJob(jobId) {
  pending.delete(jobId);
  await persistPending();
  await updateBadge();
  if (!pending.size) stopPolling();
}

/**
 * Two clocks, on purpose. The 1.2s interval gives the badge its smooth progress
 * while the worker is alive; a 30s alarm is what *wakes* the worker if Chrome
 * evicted it mid-index (intervals do not survive that). `pollOnce` is idempotent,
 * so either clock can fire without double-counting.
 */
function startPolling() {
  if (!pending.size) return;
  chrome.alarms.create("kb-poll", { periodInMinutes: 0.5 });
  if (pollTimer) return;
  pollTimer = setInterval(() => void pollOnce(), POLL_MS);
}

function stopPolling() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "kb-poll") return;
  void (async () => {
    await loadPending(); // re-adopt jobs written by a previous worker instance
    if (!pending.size) {
      chrome.alarms.clear("kb-poll");
      stopPolling();
      return;
    }
    await pollOnce();
  })();
});

/** Push the in-flight count into the toolbar badge; it is the "is it done?" glance. */
async function updateBadge() {
  const count = pending.size;
  await chrome.action.setBadgeText({ text: count ? String(count) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: count > 0 ? "#2563eb" : "#16a34a" });
  await chrome.action.setTitle({
    title: count ? `Knowledge Base - ${count} save${count === 1 ? "" : "s"} still indexing` : "Knowledge Base - idle",
  });
}

async function pollOnce() {
  const settings = await getSettings();
  for (const [jobId, state] of [...pending]) {
    if (Date.now() - (state.firstSeenAt ?? 0) > POLL_GIVEUP_AFTER) {
      await upsertHistory({ jobId, status: "unknown", error: "Stopped polling after 15 minutes; open the dashboard to check." });
      await untrackJob(jobId);
      continue;
    }
    try {
      const status = await api.jobStatus(settings.apiBase, jobId);
      const progress = status.progress ?? {};
      const terminal = ["completed", "partial", "failed", "cancelled"].includes(status.status);
      await upsertHistory({
        jobId,
        documentId: status.document_id,
        status: status.status,
        percent: Math.round(Number(progress.percent ?? 0)),
        embedded: progress.embedded,
        total: progress.total,
        error: status.error_message ?? null,
        durationMs: status.duration_ms,
      });
      if (terminal) await untrackJob(jobId);
    } catch (error) {
      // A single unreachable tick is not a failed save; only the badge reflects it.
      state.attempts = (state.attempts ?? 0) + 1;
      if (state.attempts === 3) {
        await upsertHistory({ jobId, status: "unreachable", error: error.message });
        await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
      }
      if (state.attempts > 30) await untrackJob(jobId);
    }
  }
  await persistPending();
  // Touching an extension API (not just `fetch`) is what resets the service
  // worker's idle timer, so a long index does not get the loop killed mid-flight.
  await chrome.action.setBadgeText({ text: pending.size ? String(pending.size) : "" });
  if (!pending.size) {
    chrome.alarms.clear("kb-poll");
    stopPolling();
  }
  chrome.runtime.sendMessage({ type: "JOBS_CHANGED", pending: pending.size }).catch(() => {});
}

/* ------------------------------------------------------------------- scraping */

/**
 * Run `extractPage` inside a tab. Restricted pages (chrome://, the Web Store,
 * PDFs) refuse injection - that is reported as a friendly error instead of a
 * rejected promise, because the popup shows it inline.
 */
async function scrape(tabId, options) {
  try {
    const injection = await chrome.scripting.executeScript({ target: { tabId }, func: extractPage, args: [options] });
    const result = injection?.[0]?.result;
    if (!result) throw new Error("The page returned nothing (it may still be loading - try again).");
    return result;
  } catch (error) {
    const message = String(error?.message ?? error);
    if (/chrome:\/\/|edge:\/\/|extensions:\/\/|Web Store|Cannot access|no access|permission/i.test(message)) {
      throw new Error("This page cannot be read by an extension (browser or store page). Use \"Save by URL\" instead.");
    }
    throw new Error(message);
  }
}

/** Compose the ingest payload from a scrape result + user tags. */
function toIngestPayload(scraped, { tags, settings, extraMetadata = {} }) {
  const auto = settings.autoTags ? [hostOf(scraped.finalUrl || scraped.url)] : [];
  const payload = {
    url: scraped.url || scraped.finalUrl,
    title: truncate(scraped.title, 1000) || undefined,
    source: "extension",
    tags: buildTags({ manual: tags, defaults: settings.defaultTags, auto }),
    metadata: {
      captured_by: "extension",
      capture: settings.capture,
      word_count: scraped.wordCount,
      root: scraped.rootSelector,
      truncated: Boolean(scraped.truncated),
      byline: scraped.byline || undefined,
      site_name: scraped.siteName || undefined,
      language: scraped.language || undefined,
      description: scraped.description ? truncate(scraped.description, 500) : undefined,
      ...extraMetadata,
    },
  };
  if (settings.capture === "text") payload.text = scraped.text;
  else payload.html_content = scraped.html || scraped.text;
  // The extension cannot see the Library's selected collection, so the user's
  // explicit default (options) is the filing target; unset means unfiled.
  if (settings.defaultCollectionId) payload.collection_id = settings.defaultCollectionId;
  return payload;
}

/* -------------------------------------------------------------------- actions */

/** Refuse saves from never-save hosts (U-EXT-03) with an actionable message. */
function assertSaveable(url, settings) {
  if (url && isNeverSaveHost(url, settings.neverSaveHosts)) {
    throw new Error(
      `This site (${hostOf(url)}) is on your never-save list. Remove it in extension options to save it.`,
    );
  }
}

/** Save whatever is in a tab (default: the active one). */
async function saveTab({ tabId, tags = [], capture }) {
  const settings = await getSettings();
  const tab = await chrome.tabs.get(tabId); // fail fast with a clear error if the tab is gone
  assertSaveable(tab.url, settings);

  const scraped = await scrape(tabId, { capture: capture ?? settings.capture, maxChars: settings.maxHtmlChars });
  if (!scraped.ok) throw new Error("That page has no readable article text (it may be a JS app shell or a search results page).");

  const payload = toIngestPayload(scraped, { tags, settings });
  const response = await api.savePage(settings.apiBase, payload);
  await trackJob(response.job_id, { url: payload.url, title: payload.title, kind: "page" });
  await upsertHistory({
    jobId: response.job_id,
    documentId: response.document_id,
    url: payload.url,
    title: payload.title,
    kind: "page",
    status: response.status,
    duplicateOf: response.duplicate_of ?? null,
    warnings: response.warnings ?? [],
  });
  return {
    documentId: response.document_id,
    jobId: response.job_id,
    status: response.status,
    chunks: response.chunk_count,
    duplicate: Boolean(response.duplicate_of),
    warnings: response.warnings ?? [],
    title: payload.title,
    url: payload.url,
  };
}

/** Turn a text selection (or a typed note) into a note document. */
async function saveNote({ text, title, url, tags = [] }) {
  const settings = await getSettings();
  const body = String(text ?? "").trim();
  if (body.length < 20) throw new Error("Nothing to save - select at least a sentence on the page first.");
  assertSaveable(url, settings);

  const payload = {
    text: body,
    title: truncate(title || body.split("\n")[0], 500) || "Selection",
    url: url && /^https?:\/\//.test(url) ? url : undefined,
    tags: buildTags({ manual: tags, defaults: settings.defaultTags, auto: settings.autoTags ? ["selection", hostOf(url || "")] : [] }),
  };
  if (settings.defaultCollectionId) payload.collection_id = settings.defaultCollectionId;
  const response = await api.saveText(settings.apiBase, payload);
  await trackJob(response.job_id, { url: payload.url, title: payload.title, kind: "note" });
  await upsertHistory({
    jobId: response.job_id,
    documentId: response.document_id,
    url: payload.url ?? "",
    title: payload.title,
    kind: "note",
    status: response.status,
  });
  return { documentId: response.document_id, jobId: response.job_id, status: response.status, chunks: response.chunk_count, title: payload.title };
}

/** Save every http(s) tab in the window in one batch request. */
async function saveTabs({ tabIds, tags = [] }) {
  const settings = await getSettings();
  const scrapeFirst = settings.bulkMode !== "fetch";
  const items = [];
  const skipped = [];

  for (const tabId of tabIds.slice(0, 50)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || !/^https?:\/\//.test(tab.url)) {
      skipped.push({ title: tab?.title ?? `tab ${tabId}`, reason: "not an http(s) page" });
      continue;
    }
    if (isNeverSaveHost(tab.url, settings.neverSaveHosts)) {
      skipped.push({ title: tab.title, reason: "never-save list" });
      continue;
    }
    if (!scrapeFirst) {
      items.push({ url: tab.url, title: truncate(tab.title, 1000) || undefined, tags: buildTags({ manual: tags, defaults: settings.defaultTags, auto: settings.autoTags ? [hostOf(tab.url), "bulk"] : [] }), ...(settings.defaultCollectionId ? { collection_id: settings.defaultCollectionId } : {}) });
      continue;
    }
    try {
      const scraped = await scrape(tabId, { capture: settings.capture, maxChars: Math.min(settings.maxHtmlChars, 120_000) });
      if (!scraped.ok) {
        skipped.push({ title: tab.title, reason: "no readable text" });
        continue;
      }
      const payload = toIngestPayload(scraped, { tags, settings, extraMetadata: { bulk: true } });
      items.push({ url: payload.url, title: payload.title, html_content: payload.html_content, text: payload.text, tags: payload.tags, collection_id: payload.collection_id });
    } catch (error) {
      skipped.push({ title: tab.title, reason: String(error?.message ?? error).slice(0, 160) });
    }
  }

  if (!items.length) throw new Error(`Nothing saveable in that selection (${skipped.length} skipped).`);

  const response = await api.saveBulk(settings.apiBase, items, { fetch: !scrapeFirst });
  const accepted = response.accepted ?? [];
  for (const entry of accepted) {
    await trackJob(entry.job_id, { url: entry.url, title: entry.title, kind: "bulk" });
    await upsertHistory({ jobId: entry.job_id, documentId: entry.document_id, url: entry.url, title: entry.title, kind: "bulk", status: entry.status ?? "queued" });
  }
  return {
    accepted: accepted.length,
    rejected: (response.rejected ?? []).concat(skipped.map((s) => ({ ...s, reason: s.reason }))),
    count: response.count ?? accepted.length,
  };
}

/** Index a URL the browser could not read (server-side fetch). */
async function saveUrl({ url, tags = [] }) {
  const settings = await getSettings();
  assertSaveable(url, settings);
  const response = await api.saveUrl(settings.apiBase, { url, tags: buildTags({ manual: tags, defaults: settings.defaultTags, auto: settings.autoTags ? [hostOf(url)] : [] }), ...(settings.defaultCollectionId ? { collection_id: settings.defaultCollectionId } : {}) });
  await trackJob(response.job_id, { url, title: response.title ?? url, kind: "url" });
  await upsertHistory({ jobId: response.job_id, documentId: response.document_id, url, title: response.title ?? url, kind: "url", status: response.status });
  return { documentId: response.document_id, jobId: response.job_id, status: response.status, chunks: response.chunk_count, duplicate: Boolean(response.duplicate_of) };
}

/** Depth-first search for a bookmark node by id (folder trees are small). */
function findBookmarkNode(node, id) {
  if (!node) return null;
  if (String(node.id) === String(id)) return node;
  for (const child of node.children ?? []) {
    const hit = findBookmarkNode(child, id);
    if (hit) return hit;
  }
  return null;
}

/**
 * Browsers cannot add a "save this bookmark folder" context-menu entry, so the
 * popup sends a folder id and the worker rebuilds the subtree as a Netscape
 * bookmark file. The never-save list is applied here first; the backend applies
 * it again (it is the source of truth for hosts configured on the web side).
 */
async function importBookmarkFolder({ folderId }) {
  const settings = await getSettings();
  const tree = await getBookmarkTree();
  const folder = findBookmarkNode(tree?.[0] ?? tree, folderId);
  if (!folder) throw new Error("That bookmark folder no longer exists. Close and reopen the popup.");

  const total = countUrls(folder);
  if (!total) throw new Error("That folder has no http(s) bookmarks to import.");

  let allowed = 0;
  const html = folderToNetscapeHtml(folder, {
    filterUrl: (url) => {
      const keep = !isNeverSaveHost(url, settings.neverSaveHosts);
      if (keep) allowed += 1;
      return keep;
    },
  });
  if (!allowed) throw new Error(`All ${total} bookmark(s) in that folder are on your never-save list.`);

  const response = await api.importBookmarks(settings.apiBase, html, settings.defaultCollectionId || undefined);
  return {
    queued: response.queued ?? allowed,
    blocked: (response.blocked_count ?? response.blocked?.length ?? 0) + (total - allowed),
    total,
    folders: response.folders ?? 0,
    title: String(folder.title ?? "").trim() || "Bookmarks",
  };
}

async function testConnection({ base }) {
  const settings = await getSettings();
  const target = base || settings.apiBase;
  const health = await api.health(target);
  // /api/health is exempt from the app lock, so surface the lock separately:
  // config is not exempt, and a 401 app_locked there means "reachable but
  // locked" - the options page turns that into an unlock prompt.
  let config = null;
  let locked = false;
  try {
    config = await api.config(target);
  } catch (error) {
    locked = error?.code === "app_locked";
    if (!locked) throw error;
  }
  return {
    ok: health?.status === "ok",
    locked,
    target,
    health,
    limits: config?.limits ?? null,
    embeddings: config?.embeddings ?? null,
  };
}

/** Exchange a passphrase for a token and store it locally (never synced). */
async function unlock({ passphrase }) {
  const settings = await getSettings();
  const result = await api.unlock(settings.apiBase, String(passphrase ?? ""));
  await setAppLockToken(result?.token || "");
  return { unlocked: true, hasToken: Boolean(result?.token) };
}

/** Collection list for the options-page default-collection picker. */
async function listCollections() {
  const settings = await getSettings();
  const data = await api.collections(settings.apiBase);
  return { collections: Array.isArray(data?.items) ? data.items : [] };
}

/* ------------------------------------------------------------------ lifecycle */

const MENU_ID = { save: "kb-save-page", selection: "kb-save-selection", link: "kb-save-link" };

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_ID.save, title: "Save this page to Knowledge Base", contexts: ["page"] });
    chrome.contextMenus.create({ id: MENU_ID.selection, title: "Save selection as a note", contexts: ["selection"] });
    chrome.contextMenus.create({ id: MENU_ID.link, title: "Save linked page", contexts: ["link"] });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  try {
    createMenus();
    // Only seed defaults on install; an upgrade must not reset user settings.
    const existing = await chrome.storage.sync.get(null);
    if (!existing?.apiBase) await saveSettings({});
    await loadPending();
    if (pending.size) startPolling();
    await updateBadge();
  } catch {
    // Menus/badge are best-effort at install; never surface as a broken install.
  }
});

chrome.runtime.onStartup.addListener(async () => {
  try {
    createMenus();
    await loadPending();
    if (pending.size) startPolling();
    await updateBadge();
  } catch {
    // Same best-effort contract as onInstalled.
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  try {
    if (info.menuItemId === MENU_ID.selection && tab?.id) {
      const scraped = await scrape(tab.id, { capture: "text", maxChars: 200_000, wantSelection: true });
      await saveNote({ text: info.selectionText || scraped.selection, title: `${scraped.title} - selection`, url: scraped.url });
    } else if (info.menuItemId === MENU_ID.link && info.linkUrl) {
      await saveUrl({ url: info.linkUrl });
    } else if (tab?.id) {
      await saveTab({ tabId: tab.id });
    }
  } catch (error) {
    // A context-menu click has no dialog to show the failure, so surface it in the
    // badge (red) plus the history log, which the popup renders prominently.
    await chrome.action.setBadgeText({ text: "!" });
    await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
    await upsertHistory({ status: "failed", error: String(error?.message ?? error), title: tab?.title ?? "context menu save", url: tab?.url ?? "" });
    setTimeout(() => updateBadge().catch(() => {}), 6_000);
  }
});

/** Single message router; every popup/options call lands here. */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const run = async () => {
    switch (message?.type) {
      case "GET_SNAPSHOT": {
        const settings = await getSettings();
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        return {
          settings,
          history: await getHistory(),
          pending: [...pending.keys()],
          tab: tab ? { id: tab.id, url: tab.url, title: tab.title, readable: /^https?:|^file:/.test(tab.url ?? "") } : null,
        };
      }
      case "SAVE_TAB":
        return await saveTab(message);
      case "SAVE_NOTE":
        return await saveNote(message);
      case "SAVE_URL":
        return await saveUrl(message);
      case "SAVE_TABS":
        return await saveTabs(message);
      case "IMPORT_BOOKMARK_FOLDER":
        return await importBookmarkFolder(message);
      case "TEST_CONNECTION":
        return await testConnection(message);
      case "UNLOCK":
        return await unlock(message);
      case "GET_COLLECTIONS":
        return await listCollections();
      case "REFRESH_HISTORY":
        await pollOnce();
        return { history: await getHistory() };
      case "GET_SETTINGS":
        return { settings: await getSettings() };
      case "SET_SETTINGS":
        return { settings: await saveSettings(message.patch ?? {}) };
      default:
        throw new Error(`Unknown message type: ${message?.type}`);
    }
  };

  run().then(
    (result) => sendResponse({ ok: true, result }),
    (error) => sendResponse({ ok: false, error: String(error?.message ?? error), code: error?.code ?? "error" }),
  );
  return true; // keep the channel open for the async reply
});

/** The worker may already be running when the popup opens - adopt any orphan jobs. */
loadPending()
  .then(() => {
    if (pending.size) {
      startPolling();
      updateBadge();
    }
  })
  .catch(() => {});
