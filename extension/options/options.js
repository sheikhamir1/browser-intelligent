/**
 * Options page logic: a form bound to `chrome.storage.sync`, plus a connection
 * test that goes through the service worker (an options page fetch would be
 * subject to CORS; the worker's is not).
 */
import { DEFAULT_SETTINGS, clearHistory, getHistory, getSettings, saveSettings } from "../shared/defaults.js";

const form = document.getElementById("settings");

/** Fields are matched by `name`, so the HTML stays the single source of truth. */
const FIELDS = [...form.elements].filter((node) => node.name);

function fill(settings) {
  for (const node of FIELDS) {
    const value = settings[node.name];
    if (node.type === "checkbox") node.checked = Boolean(value);
    else node.value = value ?? "";
  }
  markDirty(false);
}

function read() {
  const out = {};
  for (const node of FIELDS) {
    if (node.type === "checkbox") out[node.name] = node.checked;
    else if (node.type === "number") out[node.name] = Number(node.value);
    else out[node.name] = String(node.value).trim();
  }
  return out;
}

function markDirty(dirty) {
  form.querySelector(".primary").setAttribute("aria-dirty", String(dirty));
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

function report(node, message, kind = "idle") {
  node.textContent = message;
  node.dataset.kind = kind;
}

form.addEventListener("input", () => markDirty(true));

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const next = read();

  // Cheap validation beats a save that makes every later request fail with a
  // confusing network error.
  if (!/^https?:\/\/[^/]+/.test(next.apiBase)) return report(document.getElementById("test-result"), "API base URL must start with http:// or https:// and include the host.", "error");
  if (next.maxHtmlChars < 2_000 || next.maxHtmlChars > 1_000_000) return report(document.getElementById("test-result"), "Maximum characters must be between 2,000 and 1,000,000.", "error");
  if (!/https?:\/\/[^/]+/.test(next.dashboardUrl)) next.dashboardUrl = next.dashboardUrl.trim() || DEFAULT_SETTINGS.dashboardUrl;

  await saveSettings(next);
  markDirty(false);
  applyTheme(next.theme);
  report(document.getElementById("test-result"), "Saved.", "ok");
});

document.getElementById("reset").addEventListener("click", async () => {
  await saveSettings(DEFAULT_SETTINGS);
  fill(await getSettings());
  report(document.getElementById("test-result"), "Defaults restored and saved.", "ok");
});

document.getElementById("test").addEventListener("click", async () => {
  const resultNode = document.getElementById("test-result");
  const detailNode = document.getElementById("test-detail");
  report(resultNode, "Contacting the API...", "idle");
  detailNode.hidden = true;

  try {
    // `base` comes from the *form*, so an unsaved URL can still be tested.
    const result = await chrome.runtime.sendMessage({ type: "TEST_CONNECTION", base: read().apiBase });
    if (!result?.ok) throw new Error(result?.error ?? "The background worker did not answer.");
    const { health, limits, embeddings, target, locked } = result.result;

    const checks = Object.entries(health.checks ?? {})
      .map(([name, value]) => {
        const detail = typeof value === "string" ? value : `${value?.status ?? "?"}${value?.detail ? ` - ${value.detail}` : ""}`;
        return `  ${name}: ${detail}`;
      })
      .join("\n");

    if (locked) {
      report(resultNode, `Reachable at ${target}, but the backend is locked - enter the passphrase in App lock below and click Unlock.`, "error");
    } else {
      report(resultNode, `Reachable at ${target} - ${health.status ?? "unknown"} (v${health.version ?? "?"})`, health.status === "ok" ? "ok" : "error");
    }
    detailNode.hidden = false;
    detailNode.textContent = [
      `GET ${target}/api/health`,
      checks,
      "",
      `embeddings: ${embeddings?.provider ?? "?"}/${embeddings?.model ?? "?"} @ ${embeddings?.dimension ?? "?"}d`,
      `page limit: ${limits?.max_html_chars?.toLocaleString?.() ?? "?"} chars, message limit: ${limits?.max_message_chars ?? "?"}`,
      limits?.max_html_chars && read().maxHtmlChars > limits.max_html_chars ? `WARNING: your capture limit exceeds the server's - raise it in backend/.env instead.` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } catch (error) {
    report(resultNode, error.message, "error");
    detailNode.hidden = true;
  }
});

/**
 * Populate the default-collection picker from the backend. On any failure
 * (locked, unreachable) keep only the unfiled option plus - crucially - the
 * currently saved choice, so saving the form can never silently wipe it.
 */
async function loadCollections(settings) {
  const select = document.querySelector('select[name="defaultCollectionId"]');
  if (!select) return;
  const current = settings.defaultCollectionId || "";
  const unfiledOption = () => {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No collection (saves stay unfiled)";
    return opt;
  };
  try {
    const result = await chrome.runtime.sendMessage({ type: "GET_COLLECTIONS" });
    if (!result?.ok) throw new Error(result?.error ?? "no response");
    const items = result.result?.collections ?? [];
    select.replaceChildren(unfiledOption());
    for (const collection of items) {
      const opt = document.createElement("option");
      opt.value = collection.id;
      opt.textContent = collection.name;
      select.append(opt);
    }
    if (current && !items.some((c) => c.id === current)) {
      const stale = document.createElement("option");
      stale.value = current;
      stale.textContent = "Saved collection (not found - pick another)";
      select.append(stale);
    }
  } catch {
    select.replaceChildren(unfiledOption());
    if (current) {
      const saved = document.createElement("option");
      saved.value = current;
      saved.textContent = "Saved collection";
      select.append(saved);
    }
  }
  select.value = current;
}

document.getElementById("unlock").addEventListener("click", async () => {
  const resultNode = document.getElementById("unlock-result");
  const input = document.getElementById("passphrase");
  report(resultNode, "Unlocking...", "idle");
  try {
    const result = await chrome.runtime.sendMessage({ type: "UNLOCK", passphrase: input.value });
    if (!result?.ok) throw new Error(result?.error ?? "The background worker did not answer.");
    input.value = "";
    report(resultNode, result.result?.hasToken ? "Unlocked - saves will carry the token." : "No app lock on this backend (nothing to unlock).", "ok");
    await loadCollections(await getSettings());
  } catch (error) {
    report(resultNode, error.message, "error");
  }
});

document.getElementById("clear-history").addEventListener("click", async () => {
  await clearHistory();
  const remaining = await getHistory();
  report(document.getElementById("history-result"), `Cleared (now ${remaining.length} entries).`, "ok");
});

getSettings().then(async (settings) => {
  fill(settings);
  applyTheme(settings.theme);
  await loadCollections(settings);
  // Tell the user immediately if the saved base URL is dead, because every other
  // failure mode of this extension looks like a bug in the extension.
  chrome.runtime
    .sendMessage({ type: "TEST_CONNECTION", base: settings.apiBase })
    .then((result) => {
      if (!result?.ok) return;
      const dot = document.getElementById("test-result");
      if (result.result.locked) report(dot, "The saved backend is locked - enter the passphrase in App lock above and click Unlock.", "error");
      else if (result.result.health?.status !== "ok") report(dot, "The saved API URL is not answering. Test it above.", "error");
    })
    .catch(() => report(document.getElementById("test-result"), "The saved API URL is not answering. Test it above.", "error"));
});
